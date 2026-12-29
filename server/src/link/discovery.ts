// Finds other Macs that have "Add a Mac" open (P20), and lets them find this one. Whatever arrives is only a claim by
// somebody on this network: it fills the list, and the exchange in pairing.ts decides who is who.
import { cleanText } from '../files/localsend/protocol';
import { openMulticast, type Multicast } from '../multicast';
import { LINK_GROUP, LINK_PORT } from './types';

const ANNOUNCE_MS = 1500;
/** A Mac that hasn't been heard from for this long is off the list. */
const SEEN_MS = 6000;
/** We hear our own packets. If that stops for this long, nothing leaves this Mac. */
const DEAF_MS = 5000;
/** For the goodbye to leave on every interface before the socket closes. */
const GOODBYE_MS = 300;
const MAX_MACS = 32;
const MAX_PER_ADDRESS = 4;
const MAX_PACKET_BYTES = 1024;
export const MAX_NAME = 32;

export interface FoundMac { id: string; name: string; ip: string; port: number }

export interface Finder {
  list(): FoundMac[];
  /** Nothing gets out: see PairState. */
  blocked(): boolean;
  stop(): void;
}

export interface FinderOptions {
  /** Ours, new each time the screen opens. */
  id: string;
  name: string;
  /** Where our pairing listener is. */
  port: number;
  /** The list or `blocked` may have changed. */
  onChange: () => void;
}

/** `port` 0: it closed its screen. */
export function parseAnnouncement(msg: Buffer): Omit<FoundMac, 'ip'> | undefined {
  if (msg.length > MAX_PACKET_BYTES) return undefined;
  let o: Record<string, unknown> | null;
  try {
    o = JSON.parse(msg.toString('utf8')) as typeof o;
  } catch {
    return undefined;
  }
  if (typeof o !== 'object' || o === null || o.claudetrol !== 1 || (o.t !== 'pair' && o.t !== 'bye')) return undefined;
  const { id, name, port } = o;
  if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) return undefined;
  if (o.t === 'bye') return { id, name: '', port: 0 };
  if (typeof name !== 'string') return undefined;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return { id, name: cleanText(name, MAX_NAME) || 'Mac', port };
}

export function createFinder({ id, name, port, onChange }: FinderOptions): Finder {
  const found = new Map<string, FoundMac & { seen: number }>();
  let net: Multicast | undefined;
  let stopped = false;
  let heardSelf = Date.now();
  let failed = false; // a send failed since we last heard ourselves
  let deaf = false; // the group can't be joined at all
  const hello = Buffer.from(JSON.stringify({ claudetrol: 1, t: 'pair', id, name, port }));

  const oldest = (list: { id: string; seen: number }[]): string => list.reduce((a, b) => (b.seen < a.seen ? b : a)).id;

  function heard(mac: Omit<FoundMac, 'ip'>, ip: string): void {
    const known = found.get(mac.id);
    // A Mac on two networks is heard twice. Keep the first address: nobody else gets to move it either.
    if (known && known.ip !== ip) return;
    if (mac.port === 0) {
      if (found.delete(mac.id)) onChange();
      return;
    }
    if (!known) {
      // One address gets a few places, and a newcomer is never shut out, as in LocalSend's discovery (F54).
      const here = [...found.values()].filter((m) => m.ip === ip);
      if (here.length >= MAX_PER_ADDRESS) found.delete(oldest(here));
      else if (found.size >= MAX_MACS) found.delete(oldest([...found.values()]));
    }
    found.set(mac.id, { ...mac, ip, seen: Date.now() });
    onChange();
  }

  function tick(): void {
    for (const [k, m] of found) if (Date.now() - m.seen > SEEN_MS) found.delete(k);
    net?.send(hello);
    onChange();
  }

  void openMulticast({
    group: LINK_GROUP, port: LINK_PORT,
    onMessage(msg, ip) {
      if (stopped) return;
      const mac = parseAnnouncement(msg);
      if (!mac) return;
      if (mac.id !== id) return heard(mac, ip);
      heardSelf = Date.now();
      failed = false;
    },
    onError(_err, during) {
      if (during === 'listen') deaf = true;
      else failed = true;
      if (!stopped) onChange();
    },
  }).then((m) => {
    if (stopped) return m?.stop();
    net = m;
    tick();
  });
  const timer = setInterval(tick, ANNOUNCE_MS).unref();

  return {
    list() {
      const all = [...found.values()];
      // Anyone can take another Mac's name: show the address when two share one.
      const shared = new Set(all.filter((m) => all.some((o) => o !== m && o.name === m.name)).map((m) => m.name));
      return all.map(({ seen: _seen, ...m }) => (shared.has(m.name) ? { ...m, name: `${m.name} (${m.ip})` } : m))
        .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    },
    // One network of several may refuse packets (a VPN's does): that alone isn't "nothing gets out".
    blocked: () => deaf || (failed && Date.now() - heardSelf > ANNOUNCE_MS) || Date.now() - heardSelf > DEAF_MS,
    stop() {
      stopped = true;
      clearInterval(timer);
      // Without it, this Mac stays on the others' lists for SEEN_MS, twice if it opens the screen again.
      net?.send(Buffer.from(JSON.stringify({ claudetrol: 1, t: 'bye', id })));
      const open = net;
      setTimeout(() => open?.stop(), GOODBYE_MS).unref();
    },
  };
}
