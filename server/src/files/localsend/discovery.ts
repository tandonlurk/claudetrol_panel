// Finds LocalSend devices nearby: UDP multicast announcements, answered with an HTTPS `register`.
import { createSocket, type Socket } from 'node:dgram';
import { BlockList, isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import type { Identity } from './identity';
import { LOCALSEND_PORT, MODEL, MULTICAST_GROUP, parseInfo, plainIp, type DeviceInfo } from './protocol';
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

/** Is `ip` on a network one of our interfaces is on? A UDP packet's source is only a claim (F58). */
function onLocalSubnet(ip: string): boolean {
  const nets = new BlockList();
  for (const a of Object.values(networkInterfaces()).flat()) {
    if (a && !a.internal && a.family === 'IPv4' && a.cidr) nets.addSubnet(a.address, Number(a.cidr.split('/')[1]));
  }
  return isIPv4(ip) && nets.check(ip);
}

export function createDiscovery(opts: { identity: Identity; info: () => DeviceInfo; log: (m: string) => void }): Discovery {
  const found = new Map<string, NearbyDevice>();
  const answering = new Set<string>();
  let sock: Socket | undefined;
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
    start() {
      return new Promise((resolve) => {
        const s = createSocket({ type: 'udp4', reuseAddr: true });
        s.on('error', (err) => {
          opts.log(`files: can't look for nearby devices (${err.message}); Mac-to-Mac transfers still work`);
          try { s.close(); } catch { /* closed by an earlier error */ }
          sock = undefined;
          resolve();
        });
        s.on('message', (buf, from) => {
          try { // a throw from a listener would end the process
            const info = parseInfo(JSON.parse(buf.toString('utf8')));
            if (!info || info.fingerprint === opts.identity.fingerprint || info.deviceModel === MODEL || info.protocol !== 'https') return;
            const ip = plainIp(from.address);
            if (onLocalSubnet(ip)) void answer(info, ip);
          } catch { /* not an announcement, or the network just changed */ }
        });
        s.bind(LOCALSEND_PORT, () => {
          for (const a of Object.values(networkInterfaces()).flat()) {
            if (a && !a.internal && a.family === 'IPv4') try { s.addMembership(MULTICAST_GROUP, a.address); } catch { /* no multicast there */ }
          }
          s.unref();
          sock = s;
          resolve();
        });
      });
    },
    announce() {
      if (!sock || Date.now() - lastAnnounce < ANNOUNCE_EVERY_MS) return;
      lastAnnounce = Date.now();
      const msg = Buffer.from(JSON.stringify({ ...opts.info(), announce: true, announcement: true }));
      const out = Object.values(networkInterfaces()).flat().filter((a) => a && !a.internal && a.family === 'IPv4').map((a) => a!.address);
      // One after the other: the outgoing interface is a setting of the socket, read when the packet leaves.
      const next = (): void => {
        const ip = out.pop();
        if (!ip || !sock) return;
        try {
          sock.setMulticastInterface(ip);
          sock.send(msg, LOCALSEND_PORT, MULTICAST_GROUP, (err) => { if (err) cannotAnnounce(err); next(); });
        } catch (err) { cannotAnnounce(err as Error); next(); } // that interface went away
      };
      next();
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
      sock?.close();
      sock = undefined;
    },
  };
}
