// P19: who is signed in, and links to sign in more devices. Any signed-in browser may use it: it can already type
// into the terminals, so this gives it nothing it couldn't do there.
import type { DeviceList, DevicesRequest, Invite, SignedInDevice, TunnelState } from '@claudetrol/shared';
import type { Macs, MacsRequest } from './link/macs';
import { qrSquares } from './qr';
import type { Auth, DeviceLabel } from './types';

/** Changes this close together go out as one list. */
const SETTLE_MS = 50;
/**
 * A client's newest links that stay valid. Two, because the app replaces a link before it runs out, and someone may
 * have scanned the old one and not have tapped Sign in yet.
 */
const LINKS_PER_CLIENT = 2;
const MAX_UA_CHARS = 512;

/** Sent by the sign-in page: `navigator.maxTouchPoints`. An iPad's Safari says it's a Mac, but only the iPad has touch. */
export const TOUCH_HEADER = 'x-claudetrol-touch';

/** What a browser runs on, from what it says about itself. Fixed words only, so nothing a client sends is shown. */
export function describeDevice(userAgent: string | undefined, touchPoints?: string): DeviceLabel {
  const ua = (userAgent ?? '').slice(0, MAX_UA_CHARS);
  const has = (s: string): boolean => ua.includes(s);
  const browser = has('Edg') ? 'Edge'
    : has('Firefox/') || has('FxiOS/') ? 'Firefox'
      : has('OPR/') ? 'Opera'
        : has('Chrome/') || has('CriOS/') ? 'Chrome'
          : has('Safari/') ? 'Safari' : undefined;
  const on = (name: string, type: DeviceLabel['type']): DeviceLabel => ({ name, type, ...(browser ? { browser } : {}) });
  if (has('iPhone')) return on('iPhone', 'phone');
  if (has('iPad') || (has('Macintosh') && Number(touchPoints) > 1)) return on('iPad', 'tablet');
  if (has('Android')) return has('Mobile') ? on('Android phone', 'phone') : on('Android tablet', 'tablet');
  if (has('Macintosh')) return on('Mac', 'computer');
  if (has('Windows')) return on('Windows PC', 'computer');
  if (has('CrOS')) return on('Chromebook', 'computer');
  if (has('Linux')) return on('Linux computer', 'computer');
  return on('Browser', 'computer');
}

export interface DevicesService {
  /** Answers one request, or throws with a message for the user. */
  handle(client: { id: string; sessionId: string }, req: DevicesRequest): Promise<DeviceList | Invite | Record<string, never>>;
  /** The list as this session sees it. */
  list(sessionId: string): DeviceList;
  /** A client of this session connected, or left. */
  opened(sessionId: string): void;
  closed(client: { id: string; sessionId: string }): void;
  /** P20: a Mac linked under this id has a socket open here. */
  linkOnline(linkId: string): boolean;
  /** P20: adds the linked Macs to the list, and answers the requests about them. */
  useMacs(macs: Macs): void;
  /** `url`: the public address, while the tunnel is up. */
  setTunnel(state: TunnelState, url?: string): void;
  onChange(listener: () => void): () => void;
  stop(): void;
}

export function createDevicesService(opts: { auth: Auth; now?: () => number }): DevicesService {
  const { auth } = opts;
  const now = opts.now ?? Date.now;
  const listeners = new Set<() => void>();
  const open = new Map<string, number>(); // session id -> its open sockets
  let issued: { code: string; clientId: string; sessionId: string; expiresAt: number }[] = []; // oldest first
  let tunnel: { state: TunnelState; url?: string } = { state: 'off' };
  let timer: NodeJS.Timeout | undefined;
  let macs: Macs | undefined;

  function changed(): void {
    timer ??= setTimeout(() => {
      timer = undefined;
      for (const l of [...listeners]) l();
    }, SETTLE_MS).unref();
  }
  const offAuth = auth.onSessionsChange(changed);
  const revoke = (which: (i: (typeof issued)[number]) => boolean): void => {
    for (const i of issued) if (which(i)) auth.revokeCode(i.code);
    issued = issued.filter((i) => !which(i) && i.expiresAt > now());
  };
  // Whoever is signed out must not come back with a link they made before (F111).
  const offEnd = auth.onSessionEnd((id) => revoke((i) => i.sessionId === id));

  function list(sessionId: string): DeviceList {
    return {
      devices: auth.sessions().filter((s) => s.link === undefined).map((s): SignedInDevice => ({
        id: s.publicId, name: s.name, type: s.type, ...(s.browser ? { browser: s.browser } : {}),
        ...(s.id === sessionId ? { current: true } : {}),
        online: open.has(s.id), signedInAt: s.signedInAt, lastSeen: s.lastSeen,
      })),
      tunnel: tunnel.state,
      ...(tunnel.url ? { tunnelHost: new URL(tunnel.url).hostname } : {}),
      ...macs?.list(),
    };
  }

  async function handleMacs(req: MacsRequest): Promise<Record<string, never>> {
    if (!macs) throw new Error('not available on this server');
    await macs.handle(req);
    return {};
  }

  function invite({ id: clientId, sessionId }: { id: string; sessionId: string }): Invite {
    if (!tunnel.url) {
      throw new Error(tunnel.state === 'off'
        ? 'Claudetrol is running without a tunnel, so other devices can’t reach it'
        : 'the tunnel isn’t up yet');
    }
    const { code, expiresAt } = auth.issueCode();
    issued.push({ code, clientId, sessionId, expiresAt });
    const mine = issued.filter((i) => i.clientId === clientId);
    const old = new Set(mine.slice(0, Math.max(0, mine.length - LINKS_PER_CLIENT)));
    revoke((i) => old.has(i));
    const url = `${tunnel.url}/auth?code=${code}`;
    return { url, expiresIn: Math.max(0, expiresAt - now()), qr: qrSquares(url) };
  }

  return {
    async handle(client, req) {
      // A linked Mac may see and type into the panes, but who else may is up to the people here.
      if (auth.linkedAs(client.sessionId) !== undefined) throw new Error('not allowed');
      switch (req.op) {
        case 'list': return list(client.sessionId);
        case 'invite': return invite(client);
        case 'signOut':
          if (!auth.endPublic(req.device)) throw new Error('that device is no longer signed in');
          return {};
        default: return handleMacs(req);
      }
    },
    list,
    opened(sessionId) {
      open.set(sessionId, (open.get(sessionId) ?? 0) + 1);
      changed();
    },
    closed({ sessionId }) { // its links stay valid until they expire: a phone may be opening one right now
      const n = (open.get(sessionId) ?? 0) - 1;
      if (n > 0) open.set(sessionId, n);
      else open.delete(sessionId);
      changed();
    },
    linkOnline: (linkId) => auth.sessions().some((s) => s.link === linkId && open.has(s.id)),
    useMacs(m) {
      macs = m;
      m.onChange(changed);
    },
    setTunnel(state, url) {
      if (tunnel.state === state && tunnel.url === url) return;
      // Sessions are bound to their Host, so those of a dead address can never be used again.
      if (tunnel.url && tunnel.url !== url) auth.endOnHost(new URL(tunnel.url).hostname);
      tunnel = { state, ...(url ? { url } : {}) };
      changed();
    },
    onChange(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    stop() {
      offAuth();
      offEnd();
      clearTimeout(timer);
    },
  };
}

/** Undefined for anything that isn't a DevicesRequest. */
export function parseDevicesRequest(v: unknown): DevicesRequest | undefined {
  if (typeof v !== 'object' || v === null) return undefined;
  const { op, device, act, code, mac, name, id } = v as Record<string, unknown>;
  const short = (s: unknown): s is string => typeof s === 'string' && s !== '' && s.length <= 64;
  if (op === 'list' || op === 'invite') return { op };
  if (op === 'signOut' && short(device)) return { op, device };
  if (op === 'pair' && (act === 'open' || act === 'close' || act === 'cancel')) return { op, act };
  if (op === 'pair' && act === 'confirm' && short(code)) return { op, act, code };
  if (op === 'pairAdd' && short(mac)) return { op, mac };
  if (op === 'removeMac' && short(name)) return { op, name };
  if (op === 'removeViewer' && short(id)) return { op, id };
  return undefined;
}
