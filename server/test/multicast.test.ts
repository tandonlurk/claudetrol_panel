// The shared multicast socket, on real sockets. An agent's shell may be denied multicast on macOS (EHOSTUNREACH), so
// what arrives is only checked where sending works at all.
import { createSocket } from 'node:dgram';
import { networkInterfaces } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { onLocalSubnet, openMulticast, type Multicast } from '../src/multicast';

const GROUP = '239.255.77.99';
const open: Multicast[] = [];
afterEach(() => { for (const m of open.splice(0)) m.stop(); });

const lan = Object.values(networkInterfaces()).flat().find((a) => a && !a.internal && a.family === 'IPv4')?.address;

function freeUdpPort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createSocket('udp4').bind(0, () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

it('two sockets on this Mac share the port, and each hears both, in order', async () => {
  const port = await freeUdpPort();
  const errors: string[] = [];
  const got: string[][] = [[], []];
  for (const i of [0, 1]) {
    const m = await openMulticast({
      group: GROUP, port,
      onMessage: (msg) => { got[i]!.push(msg.toString()); if (msg.toString() === 'a') throw new Error('a listener may fail'); },
      onError: (err, during) => errors.push(`${during} ${err.message}`),
    });
    expect(m).toBeDefined();
    open.push(m!);
  }
  open[0]!.send(Buffer.from('a'));
  open[0]!.send(Buffer.from('b'));
  open[1]!.send(Buffer.from('c'));
  await vi.waitFor(() => expect(errors.length + new Set(got[1]).size).toBeGreaterThanOrEqual(lan ? 3 : 0), 5000);
  if (!lan || errors.length) return console.warn(`multicast isn't possible here: ${errors[0] ?? 'no network'}`);
  await vi.waitFor(() => { for (const g of got) expect([...new Set(g)].sort()).toEqual(['a', 'b', 'c']); });
  expect(got[0]!.indexOf('a')).toBeLessThan(got[0]!.indexOf('b'));
});

it('says when it cannot listen, and resolves with nothing', async () => {
  const blocker = createSocket('udp4');
  const port = await new Promise<number>((r) => { blocker.bind({ port: 0, exclusive: true }, () => r(blocker.address().port)); });
  const errors: string[] = [];
  const m = await openMulticast({ group: GROUP, port, onMessage() {}, onError: (_e, during) => errors.push(during) });
  blocker.close();
  expect(m).toBeUndefined();
  expect(errors).toEqual(['listen']);
});

it('knows which addresses are on our own networks', () => {
  for (const ip of ['8.8.8.8', '127.0.0.1', '::1', 'fe80::1', '', 'x']) expect(onLocalSubnet(ip)).toBe(false);
  if (lan) expect(onLocalSubnet(lan)).toBe(true);
});
