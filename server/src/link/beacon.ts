// P21: "I'm at this address now", by multicast, for a linked Mac that can't be reached over the internet: both got a new
// address while they were apart. Each packet is sealed for one link, has a fixed size and says nothing to anybody else.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { openMulticast, type Multicast } from '../multicast';
import { LINK_GROUP, LINK_PORT, type Address, type LinkSecret } from './types';

/** `hub`: this Mac shows the other one's panes, so the link is in its list of peers. */
export type Side = 'hub' | 'mac';
export interface BeaconLink extends LinkSecret { /** What this Mac is on the link. */ side: Side }

const EVERY_MS = 30_000;
/** First byte. Pairing uses the same group and sends JSON, which starts with `{`. */
const KIND = 0x01;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const TEXT_BYTES = 256;
export const BEACON_BYTES = 1 + NONCE_BYTES + TEXT_BYTES + TAG_BYTES;
const LABEL = 'claudetrol-beacon-v1';
const MAX_LINKS = 64;
/** Packets tried in each window, from one address and in all. The rest are dropped unread. */
const WINDOW_MS = 10_000;
const MAX_PER_SOURCE = 32;
const MAX_IN_ALL = 256;

/** One key per direction: a Mac hears its own packets too, and must not take them for the other's. */
const keyFor = (link: LinkSecret, from: Side): Buffer => Buffer.from(hkdfSync('sha256', Buffer.from(link.key, 'hex'), Buffer.alloc(0), `${LABEL} ${from}`, 32));

export function sealBeacon(link: BeaconLink, address: Address): Buffer {
  const text = Buffer.alloc(TEXT_BYTES, ' ');
  if (text.write(JSON.stringify(address)) >= TEXT_BYTES) throw new Error('the address is too long for a beacon');
  const nonce = randomBytes(NONCE_BYTES);
  const c = createCipheriv('aes-256-gcm', keyFor(link, link.side), nonce);
  return Buffer.concat([Buffer.of(KIND), nonce, c.update(text), c.final(), c.getAuthTag()]);
}

/** The address in it, if the other side of `link` sealed it. */
export function openBeacon(link: BeaconLink, packet: Buffer): Address | undefined {
  if (packet.length !== BEACON_BYTES || packet[0] !== KIND) return undefined;
  try {
    const d = createDecipheriv('aes-256-gcm', keyFor(link, link.side === 'hub' ? 'mac' : 'hub'), packet.subarray(1, 1 + NONCE_BYTES), { authTagLength: TAG_BYTES });
    d.setAuthTag(packet.subarray(BEACON_BYTES - TAG_BYTES));
    const text = Buffer.concat([d.update(packet.subarray(1 + NONCE_BYTES, BEACON_BYTES - TAG_BYTES)), d.final()]);
    const { url, at } = JSON.parse(text.toString('utf8')) as Record<string, unknown>;
    return typeof url === 'string' && Number.isSafeInteger(at) ? { url, at: at as number } : undefined;
  } catch {
    return undefined;
  }
}

export interface Beacon {
  /** Sends to these links now, if there is an address to tell. */
  send(ids: ReadonlySet<string>): void;
  start(): Promise<void>;
  stop(): void;
}

export interface BeaconOptions {
  /** Read again each time: Macs come and go while the server runs. */
  links: () => BeaconLink[];
  address: () => Address | undefined;
  /** Who gets a packet on each round. */
  wanted: () => ReadonlySet<string>;
  /** The other side of this link says where it is. Its age isn't checked. */
  onAddress: (id: string, address: Address) => void;
  log: (m: string) => void;
  open?: typeof openMulticast;
  /** Changes when this Mac joins or leaves a network. */
  networks?: () => string;
  everyMs?: number;
}

const currentNetworks = (): string => Object.values(networkInterfaces()).flat()
  .filter((a) => a && !a.internal && a.family === 'IPv4').map((a) => a!.cidr).sort().join(' ');

export function createBeacon(opts: BeaconOptions): Beacon {
  const open = opts.open ?? openMulticast;
  const networks = opts.networks ?? currentNetworks;
  let socket: Multicast | undefined;
  let joined = '';
  let opening = false;
  let stopped = true;
  let warned = false;
  let timer: NodeJS.Timeout | undefined;
  let window = { since: 0, all: 0, from: new Map<string, number>() };

  const links = (): BeaconLink[] => opts.links().slice(0, MAX_LINKS);

  function allowed(ip: string): boolean {
    const now = Date.now();
    if (now - window.since >= WINDOW_MS || now < window.since) window = { since: now, all: 0, from: new Map() };
    const n = (window.from.get(ip) ?? 0) + 1;
    if (n > MAX_PER_SOURCE || window.all >= MAX_IN_ALL) return false;
    window.from.set(ip, n);
    window.all++;
    return true;
  }

  function heard(packet: Buffer, ip: string): void {
    if (stopped || packet.length !== BEACON_BYTES || packet[0] !== KIND || !allowed(ip)) return;
    for (const link of links()) {
      const address = openBeacon(link, packet);
      if (address) return opts.onAddress(link.id, address);
    }
  }

  function close(): void {
    socket?.stop();
    socket = undefined;
  }

  /**
   * A socket only while there are linked Macs: listening makes macOS ask for Local Network access. It hears only the
   * networks it was opened on, so a new one takes a new socket: that is when two Macs meet again.
   */
  async function settle(): Promise<void> {
    if (opening) return;
    const here = networks();
    if (socket && (!links().length || here !== joined)) close();
    if (socket || !links().length) return;
    joined = here;
    opening = true;
    try {
      const s = await open({
        group: LINK_GROUP, port: LINK_PORT, onMessage: heard,
        onError(err, during) {
          if (during === 'listen') socket = undefined; // it's closed; the next round tries again
          if (warned) return;
          warned = true;
          opts.log(`linked Macs can't be looked for on this network (${err.message}); if this stays, allow Local Network access for the app running the server (System Settings > Privacy & Security)`);
        },
      });
      if (stopped) s?.stop();
      else socket = s;
    } catch (err) {
      opts.log(`linked Macs can't be looked for on this network (${err instanceof Error ? err.message : String(err)})`);
    } finally {
      opening = false;
    }
  }

  function send(ids: ReadonlySet<string>): void {
    const address = opts.address();
    if (!socket || !address) return;
    for (const link of links()) if (ids.has(link.id)) socket.send(sealBeacon(link, address));
  }

  return {
    send,
    async start() {
      if (!stopped) return;
      stopped = false;
      timer = setInterval(() => void settle().then(() => { if (!stopped) send(opts.wanted()); }), opts.everyMs ?? EVERY_MS);
      timer.unref();
      await settle();
    },
    stop() {
      stopped = true;
      clearInterval(timer);
      close();
    },
  };
}
