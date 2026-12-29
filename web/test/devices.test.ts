// P19: the devices state in the store, the route, and the words and QR code on the screen.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceList, SignedInDevice } from '@claudetrol/shared';
import type { StoreImpl } from '../src/data/store';
import { ago, arrivals, clock, deviceDetail, hasPhone, newestOther, qrPath } from '../src/lib/devices';
import { parseRoute } from '../src/lib/route';
import { connectStore, type FakeSocket } from './fakes';

const NOW = 1_800_000_000_000;
const device = (over: Partial<SignedInDevice>): SignedInDevice => ({
  id: 'a', name: 'iPhone', type: 'phone', online: false, signedInAt: NOW, lastSeen: NOW, ...over,
});
const mac = device({ id: 'm', name: 'Mac', type: 'computer', browser: 'Chrome', current: true, online: true });
const list = (...devices: SignedInDevice[]): DeviceList => ({ devices, tunnel: 'up', tunnelHost: 'a.trycloudflare.com' });

describe('the store', () => {
  let store: StoreImpl;
  let sockets: FakeSocket[];
  const lastId = (): string => (sockets[0]!.sentOf('devices').at(-1) as { id: string }).id;
  beforeEach(async () => {
    vi.useFakeTimers();
    ({ store, sockets } = await connectStore());
  });
  afterEach(() => {
    store.stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const hello = (features: string[]) => sockets[0]!.deliver({ t: 'hello', protocol: 1, serverVersion: 'x', panes: [], features });

  it('is off until the server says it lists devices', () => {
    expect(store.getState().devices).toEqual({ on: false });
    hello(['devices']);
    expect(store.getState().devices).toEqual({ on: true });
    expect(store.getState().files.on).toBe(false);
  });

  it('keeps the answer to a list request, and every push after it', async () => {
    hello(['devices']);
    const asked = store.devices({ op: 'list' });
    sockets[0]!.deliver({ t: 'devicesReply', id: lastId(), ok: true, result: list(mac) });
    await asked;
    expect(store.getState().devices.list?.devices).toEqual([mac]);
    sockets[0]!.deliver({ t: 'deviceList', ...list(device({}), mac) });
    expect(store.getState().devices.list?.devices).toHaveLength(2);
    sockets[0]!.deliver({ t: 'deviceList', devices: mac, tunnel: 'off' } as never);
    expect(store.getState().devices.list?.tunnel).toBe('up'); // malformed: ignored
  });

  it('rejects with the server\'s words, when the connection drops, and after a while', async () => {
    const refused = expect(store.devices({ op: 'signOut', device: 'x' })).rejects.toThrow('no longer signed in');
    sockets[0]!.deliver({ t: 'devicesReply', id: lastId(), ok: false, error: 'that device is no longer signed in' });
    await refused;
    const late = expect(store.devices({ op: 'invite' })).rejects.toThrow('no answer');
    await vi.advanceTimersByTimeAsync(16_000);
    await late;
    const dropped = expect(store.devices({ op: 'invite' })).rejects.toThrow('connection lost');
    sockets[0]!.drop();
    await dropped;
  });
});

it('#/devices is a route, and only that', () => {
  expect(parseRoute('#/devices')).toEqual({ view: 'devices' });
  expect(parseRoute('#/devices/')).toEqual({ view: 'devices' });
  expect(parseRoute('#/devices/x').view).toBe('dashboard');
});

describe('the words', () => {
  it('ago', () => {
    expect([-5000, 59_000, 60_000, 3_600_000, 86_400_000, 3 * 86_400_000].map((ms) => ago(NOW - ms, NOW)))
      .toEqual(['just now', 'just now', '1 min ago', '1 h ago', '1 day ago', '3 days ago']);
  });
  it('says what a device is and when it was last here', () => {
    expect(deviceDetail(mac, NOW)).toBe('Chrome · open now');
    expect(deviceDetail(device({ lastSeen: NOW - 300_000 }), NOW)).toBe('last seen 5 min ago');
    expect(deviceDetail(device({ type: 'script' }), NOW)).toContain('signed in just now');
  });
  it('a script or this browser never counts as the new device', () => {
    const script = device({ id: 's', type: 'script' });
    const phone = device({ id: 'p' });
    expect(newestOther(list(script, mac))).toBeUndefined();
    expect(newestOther(list(script, phone, mac))).toBe(phone);
    expect(arrivals(list(script, phone, mac), new Set())).toEqual([phone]);
    expect(arrivals(list(phone, mac), new Set(['p', 'm']))).toEqual([]);
    expect([hasPhone(undefined), hasPhone(list(mac)), hasPhone(list(phone))]).toEqual([false, false, true]);
  });
  it('clock', () => expect([462, 60, 5].map(clock)).toEqual(['7:42', '1:00', '0:05']));
});

it('qrPath draws every dark square once, moved in by the margin', () => {
  expect(qrPath(['1101', '0000', '0011'], 4)).toBe('M4 4h2v1h-2zM7 4h1v1h-1zM6 6h2v1h-2z');
});
