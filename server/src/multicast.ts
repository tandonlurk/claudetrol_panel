// UDP multicast on every network this Mac is on: LocalSend's discovery (P16), pairing and beacons between Macs (P20).
import { createSocket } from 'node:dgram';
import { BlockList, isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';

export interface Multicast {
  /** On every interface, one after the other. */
  send(msg: Buffer): void;
  stop(): void;
}

export interface MulticastOptions {
  group: string;
  port: number;
  /** Only packets whose source is on one of our own networks (F58: it's still only a claim). A throw is swallowed. */
  onMessage: (msg: Buffer, ip: string) => void;
  /** `listen`: nothing will be received. `send`: often macOS's Local Network permission (EHOSTUNREACH). */
  onError: (err: Error, during: 'listen' | 'send') => void;
}

/** This Mac's IPv4 addresses, one per network it's on. */
const ownInterfaces = () => Object.values(networkInterfaces()).flat().filter((a) => a !== undefined && !a.internal && a.family === 'IPv4').map((a) => a!);

/** Is `ip` on a network one of our interfaces is on? Our own addresses are. */
export function onLocalSubnet(ip: string): boolean {
  if (!isIPv4(ip)) return false;
  const nets = new BlockList();
  for (const a of ownInterfaces()) if (a.cidr) nets.addSubnet(a.address, Number(a.cidr.split('/')[1]));
  return nets.check(ip);
}

/** Resolves once listening, or with undefined after an onError('listen'). Several sockets may share a group and port. */
export function openMulticast({ group, port, onMessage, onError }: MulticastOptions): Promise<Multicast | undefined> {
  return new Promise((resolve) => {
    const s = createSocket({ type: 'udp4', reuseAddr: true });
    let open = true;
    const stop = (): void => {
      open = false;
      try { s.close(); } catch { /* closed by an earlier error */ }
    };
    s.on('error', (err) => {
      if (!open) return;
      stop();
      onError(err, 'listen');
      resolve(undefined);
    });
    s.on('message', (msg, from) => {
      try { // a throw from a listener would end the process
        if (onLocalSubnet(from.address)) onMessage(msg, from.address);
      } catch { /* not what the listener expected, or the network just changed */ }
    });
    s.bind(port, () => {
      for (const a of ownInterfaces()) try { s.addMembership(group, a.address); } catch { /* no multicast there */ }
      s.unref();
      // One after the other: the outgoing interface is a setting of the socket, read when the packet leaves.
      const queue: { msg: Buffer; ip: string }[] = [];
      let sending = false;
      const next = (): void => {
        const out = open ? queue.shift() : undefined;
        sending = out !== undefined;
        if (!out) return;
        try {
          s.setMulticastInterface(out.ip);
          s.send(out.msg, port, group, (err) => { if (err && open) onError(err, 'send'); next(); });
        } catch (err) { onError(err as Error, 'send'); next(); } // that interface went away
      };
      resolve({
        send(msg) {
          queue.push(...ownInterfaces().map((a) => ({ msg, ip: a.address })));
          if (!sending) next();
        },
        stop,
      });
    });
  });
}
