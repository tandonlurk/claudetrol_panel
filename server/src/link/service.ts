// P20/P21: the server's side of its links to other Macs. It lets a Mac that shows our panes sign in, signs this Mac in
// to the Macs whose panes it shows, and keeps both sides knowing the other's address, which changes with every tunnel.
import { moveLink, readPeers, type HubConfig, type PeersFile } from '../config';
import type { openMulticast } from '../multicast';
import { createBeacon, type BeaconLink } from './beacon';
import {
  buildAnswer, buildRequest, CLOCK_ERROR, CLOCK_WINDOW_MS, LINK_PATH, linkUrl, MAX_LINK_BODY, parseRequest, readAnswer, requestIsGenuine,
  sameHost, usableAddress, type LinkOp, type LinkReply,
} from './messages';
import type { Address, LinkAnswer, LinkSecret, LinkService, LinkServiceOptions } from './types';

/** Longer than a message can stay valid: its time may lie as far ahead as behind. */
const NONCE_MS = 2 * CLOCK_WINDOW_MS + 60_000;
/** Kept per link. Only genuine messages get this far, so one Mac can't use up another's. Room for one every second. */
const MAX_NONCES = 1000;
/** A new tunnel takes a few seconds to answer, and a Mac that hears of it too early remembers that it didn't. */
const SETTLE_MS = 4000;
const RETRY_MS = [5000, 15_000, 60_000, 300_000];
const TIMEOUT_MS = 10_000;
const REMOVE_TIMEOUT_MS = 4000;
const COOKIE = 'ct_auth=';

const NOT_THERE = 'Not reachable at its last address. If it’s running, put both Macs on the same network once.';
const REFUSED = 'It refuses this Mac. If that stays, remove it here and add it again.';
const STRANGER = 'Another server answers at its last address. Put both Macs on the same network once.';
const TOO_OLD = 'Claudetrol on that Mac is too old for this. Update it there.';

type Role = 'peer' | 'hub';
type Link = LinkSecret & { role: Role; url?: string };

/** For tests: two Macs in one process need their own storage, and nobody wants to wait. */
export interface LinkServiceDeps {
  readPeers?: () => { file: PeersFile };
  moveLink?: typeof moveLink;
  openMulticast?: typeof openMulticast;
  networks?: () => string;
  now?: () => number;
  settleMs?: number;
  retryMs?: readonly number[];
  beaconMs?: number;
}

const failure = (message: string, refused = false): Error => Object.assign(new Error(message), { refused });

/** The body as text, or undefined once it's longer than any answer of ours. */
async function shortText(res: Response): Promise<string | undefined> {
  if (!res.body) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > MAX_LINK_BODY) return undefined; // leaving the loop cancels the rest
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createLinkService(opts: LinkServiceOptions, deps: LinkServiceDeps = {}): LinkService {
  const read = (): PeersFile => (deps.readPeers ?? readPeers)().file;
  const move = deps.moveLink ?? moveLink;
  const now = deps.now ?? Date.now;
  const retryMs = deps.retryMs ?? RETRY_MS;
  const settleMs = deps.settleMs ?? SETTLE_MS;
  const log = opts.log ?? ((m: string) => console.log(`[claudetrol] ${m}`));

  let mine: Address | undefined;
  /** As others are told it: valid as of now, so a clock that was wrong when the tunnel came up does no harm. */
  const current = (): Address | undefined => (mine ? { url: mine.url, at: now() } : undefined);
  let stopped = false;
  const nonces = new Map<string, Map<string, number>>(); // link id -> nonce -> when it can be forgotten
  /** Links whose other side didn't answer the last time we tried. They get beacons too. */
  const silent = new Set<string>();
  const told = new Map<string, string>(); // link id -> the address of ours it knows
  const telling = new Map<string, { attempt: number; timer?: NodeJS.Timeout; running?: AbortController }>();

  function links(): Link[] {
    const { peers, hubs } = read();
    return [
      ...peers.flatMap((p): Link[] => (p.id && p.key ? [{ id: p.id, key: p.key, role: 'peer', url: p.url }] : [])),
      ...hubs.map((h): Link => ({ id: h.id, key: h.key, role: 'hub', ...(h.url ? { url: h.url } : {}) })),
    ];
  }

  /** The other side of `link` proved that it said this. */
  function heardFrom(link: Link, address: Address | undefined): void {
    const a = usableAddress(address, now());
    if (address && !a) log('a linked Mac gave an address that can’t be used; ignored');
    if (!a) return;
    const role = move(link.id, a.url, a.at);
    if (!role) return;
    notify(() => opts.onMoved({ id: link.id, role }));
    tell(link.id); // it may have moved before it could hear from us
  }

  function notify(fn: () => void): void {
    try {
      fn();
    } catch (err) {
      log(`linked Macs: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ----- what other Macs send -----

  /** False if this nonce was used before. */
  function firstUse(id: string, nonce: string): boolean {
    const t = now();
    const used = nonces.get(id) ?? new Map<string, number>();
    for (const [n, until] of used) {
      if (until > t) break; // oldest first
      used.delete(n);
    }
    if (used.has(nonce) || used.size >= MAX_NONCES) return false;
    used.set(nonce, t + NONCE_MS);
    nonces.set(id, used);
    return true;
  }

  function handle(body: string, host: string | undefined): LinkAnswer {
    const refuse = (status: number, error: string): LinkAnswer => ({ kind: 'reply', status, body: { ok: false, error }, failed: true });
    const parsed = parseRequest(body);
    if (!parsed) return refuse(400, 'bad request');
    const { request } = parsed;
    const file = read();
    const hub: HubConfig | undefined = file.hubs.find((h) => h.id === request.id);
    const peer = file.peers.find((p) => p.id === request.id);
    const key = hub?.key ?? peer?.key;
    // An unknown id is checked against a key too, and answered alike.
    const genuine = requestIsGenuine(key ?? '0'.repeat(64), request, parsed.mac);
    if (!key || !genuine || !sameHost(request.host, host)) return refuse(401, 'refused');
    const link: Link = { id: request.id, key, role: hub ? 'hub' : 'peer' };
    const reply = (status: number, a: LinkReply): LinkAnswer => ({ kind: 'reply', status, body: buildAnswer(key, request, a) });
    if (Math.abs(now() - request.time) > CLOCK_WINDOW_MS) return reply(401, { error: 'clock' });
    // We show that Mac's panes; it was never allowed to see ours.
    if (request.op === 'signIn' && !hub) return refuse(401, 'refused');
    if (!firstUse(request.id, request.nonce)) return refuse(401, 'refused');

    if (request.op === 'remove') {
      forget(link.id);
      notify(() => opts.onRemoved({ id: link.id, role: link.role }));
      return reply(200, {});
    }
    silent.delete(link.id);
    // Whoever reached us at our address needn't be told it.
    if (mine && sameHost(request.host, new URL(mine.url).host)) acknowledged(link.id, mine.url);
    heardFrom(link, request.address);
    if (request.op === 'address') return reply(200, mine ? { address: current()! } : {});
    return {
      kind: 'signIn', hub: read().hubs.find((h) => h.id === request.id) ?? hub!,
      proof: (cookie, sessionKey) => buildAnswer(key, request, {
        cookie: cookie.split(';')[0]!, ...(sessionKey !== undefined ? { key: sessionKey } : {}),
      }),
    };
  }

  // ----- what this Mac sends -----

  /** Rejects unless the Mac that holds the key answered this very message. */
  async function post(link: LinkSecret & { url: string }, op: LinkOp, signal: AbortSignal): Promise<LinkReply> {
    const { request, body } = buildRequest(link, op, link.url, op === 'remove' ? undefined : current(), now());
    let res: Response;
    let text: string | undefined;
    try {
      res = await fetch(`${link.url}${LINK_PATH}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body, redirect: 'manual', cache: 'no-store', signal,
      });
      text = await shortText(res);
    } catch (err) {
      if (signal.aborted) throw failure('timed out');
      throw failure((err as { name?: string }).name === 'TypeError' ? NOT_THERE : 'the connection broke off');
    }
    const cookie = op === 'signIn' ? res.headers.getSetCookie().map((c) => c.split(';')[0]!).find((c) => c.startsWith(COOKIE)) : undefined;
    const answer = text === undefined ? undefined : readAnswer(link.key, request, text, cookie);
    if (answer?.error === 'clock') throw failure(CLOCK_ERROR, true);
    if (answer && res.status === 200) return answer;
    // From here on nothing is proven: it may be Cloudflare, or whoever has the address now.
    if (res.status === 200) throw failure(STRANGER);
    if (res.status === 401) throw failure(REFUSED, true);
    if (res.status === 429) throw failure('Too many attempts, waiting a minute.', true);
    if (res.status === 404 || res.status === 405) throw failure(TOO_OLD, true);
    throw failure(NOT_THERE);
  }

  function acknowledged(id: string, url: string): void {
    if (url !== mine?.url) return; // it changed meanwhile
    told.set(id, url);
    stopTelling(id);
  }

  function stopTelling(id: string): void {
    const t = telling.get(id);
    clearTimeout(t?.timer);
    t?.running?.abort();
    telling.delete(id);
  }

  function forget(id: string): void {
    stopTelling(id);
    told.delete(id);
    silent.delete(id);
    nonces.delete(id);
  }

  /** Tells the Mac on this link where we are, from now on until it has answered. Starts over if already at it. */
  function tell(id: string, delay = 0): void {
    stopTelling(id);
    if (stopped || !mine || told.get(id) === mine.url) return;
    const state: { attempt: number; timer?: NodeJS.Timeout; running?: AbortController } = { attempt: 0 };
    telling.set(id, state);
    const attempt = async (): Promise<void> => {
      const link = links().find((l) => l.id === id); // its address may be news, and it may be gone
      const address = mine;
      if (!link || !address) return void telling.delete(id);
      state.running = new AbortController();
      try {
        if (!link.url) throw failure(NOT_THERE);
        const answer = await post({ ...link, url: link.url }, 'address', AbortSignal.any([state.running.signal, AbortSignal.timeout(TIMEOUT_MS)]));
        if (telling.get(id) !== state) return;
        silent.delete(id);
        acknowledged(id, address.url);
        heardFrom(link, answer.address);
      } catch {
        if (telling.get(id) !== state) return;
        silent.add(id);
        state.timer = setTimeout(() => void attempt(), retryMs[Math.min(state.attempt++, retryMs.length - 1)]!).unref();
      }
    };
    state.timer = setTimeout(() => void attempt(), delay).unref();
  }

  const beacon = createBeacon({
    links: () => links().map((l): BeaconLink => ({ id: l.id, key: l.key, side: l.role === 'peer' ? 'hub' : 'mac' })),
    address: current,
    wanted: () => new Set([...opts.unreachable(), ...silent]),
    onAddress(id, address) {
      const link = links().find((l) => l.id === id);
      if (link) heardFrom(link, address);
    },
    log,
    ...(deps.openMulticast ? { open: deps.openMulticast } : {}),
    ...(deps.networks ? { networks: deps.networks } : {}),
    ...(deps.beaconMs !== undefined ? { everyMs: deps.beaconMs } : {}),
  });
  let announce: NodeJS.Timeout | undefined;

  return {
    address: () => mine,
    setAddress(raw) {
      const url = linkUrl(raw);
      if (raw !== undefined && !url) log('this Mac’s address isn’t one that linked Macs accept; they won’t be told');
      if (url === mine?.url) return;
      clearTimeout(announce);
      for (const id of [...telling.keys()]) stopTelling(id);
      mine = url ? { url, at: now() } : undefined;
      if (!mine) return;
      const all = links().map((l) => l.id);
      for (const id of all) tell(id, settleMs);
      announce = setTimeout(() => beacon.send(new Set(all)), settleMs).unref();
    },
    handle,
    async signIn(peer, signal) {
      const sent = mine?.url;
      try {
        const { cookie, key } = await post(peer, 'signIn', signal);
        if (cookie === undefined) throw failure(STRANGER);
        silent.delete(peer.id);
        if (sent) acknowledged(peer.id, sent);
        return { cookie, ...(key !== undefined ? { key } : {}) };
      } catch (err) {
        silent.add(peer.id);
        throw err;
      }
    },
    async sendRemove(link) {
      forget(link.id);
      if (!link.url) return;
      await post({ ...link, url: link.url }, 'remove', AbortSignal.timeout(REMOVE_TIMEOUT_MS)).catch(() => {});
    },
    async start() {
      stopped = false;
      await beacon.start();
    },
    stop() {
      stopped = true;
      clearTimeout(announce);
      for (const id of [...telling.keys()]) stopTelling(id);
      beacon.stop();
    },
  };
}
