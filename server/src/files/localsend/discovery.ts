// Finds LocalSend devices nearby: UDP multicast announcements, answered with an HTTPS `register`.
import { createSocket, type Socket } from 'node:dgram';
import { networkInterfaces } from 'node:os';
import type { Identity } from './identity';
import { LOCALSEND_PORT, MODEL, MULTICAST_GROUP, parseInfo, plainIp, type DeviceInfo } from './protocol';
import { post } from './sender';

/** A device that hasn't been heard from for this long is dropped. */
const SEEN_MS = 90_000;
const MAX_DEVICES = 64;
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
  let sock: Socket | undefined;
  let lastAnnounce = 0;

  function seen(info: DeviceInfo, ip: string): void {
    // Claudetrol Macs are listed by name already; plain-http devices can't prove who they are.
    if (info.fingerprint === opts.identity.fingerprint || info.deviceModel === MODEL || info.protocol !== 'https') return;
    if (!found.has(info.fingerprint) && found.size >= MAX_DEVICES) return;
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
          s.close();
          sock = undefined;
          resolve();
        });
        s.on('message', (buf, from) => {
          let info: DeviceInfo | undefined;
          try { info = parseInfo(JSON.parse(buf.toString('utf8'))); } catch { return; }
          if (!info || info.fingerprint === opts.identity.fingerprint || info.deviceModel === MODEL || info.protocol !== 'https') return;
          void answer(info, plainIp(from.address));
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
          sock.send(msg, LOCALSEND_PORT, MULTICAST_GROUP, next);
        } catch { next(); } // that interface went away
      };
      next();
    },
    seen,
    devices() {
      for (const [k, d] of found) if (Date.now() - d.seen > SEEN_MS) found.delete(k);
      return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
    },
    stop() {
      sock?.close();
      sock = undefined;
    },
  };
}
