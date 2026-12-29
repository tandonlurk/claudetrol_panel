// Finds LocalSend devices nearby: UDP multicast announcements, answered with an HTTPS `register`.
import { openMulticast, type Multicast } from '../../multicast';
import type { Identity } from './identity';
import { LOCALSEND_PORT, MODEL, MULTICAST_GROUP, parseInfo, type DeviceInfo } from './protocol';
import { post } from './sender';

/** A device that hasn't been heard from for this long is dropped. */
const SEEN_MS = 90_000;
const MAX_DEVICES = 64;
const MAX_PER_ADDRESS = 2;
const ANNOUNCE_EVERY_MS = 3000;

export interface NearbyDevice { fingerprint: string; name: string; ip: string; port: number; seen: number }

export interface Discovery {
  start(): Promise<void>;
  /** Ask everyone to say hello. Answers come in over the next second or so. */
  announce(): void;
  /** A device that proved its fingerprint to our server. */
  seen(info: DeviceInfo, ip: string): void;
  devices(): NearbyDevice[];
  stop(): void;
}

export function createDiscovery(opts: { identity: Identity; info: () => DeviceInfo; log: (m: string) => void }): Discovery {
  const found = new Map<string, NearbyDevice>();
  const answering = new Set<string>();
  let net: Multicast | undefined;
  let lastAnnounce = 0;
  let warned = false;

  function cannotAnnounce(err: Error): void {
    if (warned) return;
    warned = true;
    opts.log(`files: couldn't announce to nearby devices (${err.message}); if this stays, allow Local Network access for the app running the server (System Settings > Privacy & Security)`);
  }

  const oldest = (list: NearbyDevice[]): string => list.reduce((a, b) => (b.seen < a.seen ? b : a)).fingerprint;

  function prune(): void {
    for (const [k, d] of found) if (Date.now() - d.seen > SEEN_MS) found.delete(k);
  }

  function seen(info: DeviceInfo, ip: string): void {
    // Claudetrol Macs are listed by name already; plain-http devices can't prove who they are.
    if (info.fingerprint === opts.identity.fingerprint || info.deviceModel === MODEL || info.protocol !== 'https') return;
    prune();
    // Certificates are free: one address gets a couple of places, and a newcomer is never shut out (F54).
    if (found.get(info.fingerprint)?.ip !== ip) {
      const here = [...found.values()].filter((d) => d.ip === ip);
      if (here.length >= MAX_PER_ADDRESS) found.delete(oldest(here));
      else if (found.size >= MAX_DEVICES) found.delete(oldest([...found.values()]));
    }
    found.set(info.fingerprint, { fingerprint: info.fingerprint, name: info.alias, ip, port: info.port, seen: Date.now() });
  }

  async function answer(info: DeviceInfo, ip: string): Promise<void> {
    if (answering.has(ip) || answering.size >= 16) return;
    answering.add(ip);
    try {
      // Only a device whose server really holds the announced certificate gets our reply, and gets listed.
      await post(opts.identity, { addresses: [ip], port: info.port, fingerprint: info.fingerprint }, '/register', JSON.stringify(opts.info()));
      seen(info, ip);
    } catch { /* not reachable, or not what it claims */ } finally {
      answering.delete(ip);
    }
  }

  return {
    async start() {
      net = await openMulticast({
        group: MULTICAST_GROUP, port: LOCALSEND_PORT,
        onMessage(msg, ip) {
          const info = parseInfo(JSON.parse(msg.toString('utf8')));
          if (!info || info.fingerprint === opts.identity.fingerprint || info.deviceModel === MODEL || info.protocol !== 'https') return;
          void answer(info, ip);
        },
        onError(err, during) {
          if (during === 'send') return cannotAnnounce(err);
          opts.log(`files: can't look for nearby devices (${err.message}); Mac-to-Mac transfers still work`);
          net = undefined;
        },
      });
    },
    announce() {
      if (!net || Date.now() - lastAnnounce < ANNOUNCE_EVERY_MS) return;
      lastAnnounce = Date.now();
      net.send(Buffer.from(JSON.stringify({ ...opts.info(), announce: true, announcement: true })));
    },
    seen,
    devices() {
      prune();
      const all = [...found.values()];
      // Anyone can take another device's name: show the address when two share one.
      const shared = new Set(all.filter((d) => all.some((o) => o !== d && o.name === d.name)).map((d) => d.name));
      return all.map((d) => (shared.has(d.name) ? { ...d, name: `${d.name} (${d.ip})` } : d))
        .sort((a, b) => a.name.localeCompare(b.name));
    },
    stop() {
      net?.stop();
      net = undefined;
    },
  };
}
