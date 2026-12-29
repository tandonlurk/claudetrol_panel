// P19, P20: the devices state in the store, the route, and the words and QR code on the screen.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceList, PairState, SignedInDevice } from '@claudetrol/shared';
import type { StoreImpl } from '../src/data/store';
import {
  ago, arrivals, clock, codeGroups, deviceDetail, hasPhone, macDetail, newestOther, pairCard, pairNeeds, qrPath,
} from '../src/lib/devices';
import { MockDevices } from '../src/mock/devices';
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

  it('keeps Macs and pairing, and spells out bidi tricks in the names other Macs chose (P20)', () => {
    const pair: PairState = { step: 'compare', role: 'added', mac: 'a\u202eb', code: '000123', found: [{ id: 'f', name: 'x\u202ey' }], closesIn: 1 };
    sockets[0]!.deliver({ t: 'deviceList', ...list(mac), macs: [{ name: 'air', status: 'online' }], viewers: [{ id: 'v', name: '\u2066z', online: false }], pair });
    expect(store.getState().devices.list).toMatchObject({
      macs: [{ name: 'air' }], viewers: [{ name: '<U+2066>z' }], pair: { mac: 'a<U+202E>b', found: [{ name: 'x<U+202E>y' }] },
    });
    sockets[0]!.deliver({ t: 'deviceList', ...list(mac) }); // closed again, and a server that can't add Macs
    expect(Object.keys(store.getState().devices.list!)).not.toContain('pair');
    expect(store.getState().devices.list!.macs).toBeUndefined();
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

describe('adding a Mac (P20)', () => {
  const pair = (over: Partial<PairState>): PairState => ({ step: 'looking', found: [], closesIn: 1000, mac: 'air', ...over });

  it('says who has to do what, on both sides', () => {
    const adding = pairCard(pair({ step: 'compare', role: 'adding', code: '482913' }));
    expect(adding).toMatchObject({ title: 'Is this code also on air?', code: '482 913', no: { act: 'cancel' }, yes: { label: 'It matches', act: 'confirm' } });
    const added = pairCard(pair({ step: 'compare', role: 'added', mac: 'studio', code: '482913' }));
    expect(added).toMatchObject({ title: 'studio wants to add this Mac', no: { act: 'cancel' }, yes: { label: 'Allow', act: 'confirm' } });
    expect(added.text).toContain('see and type into this Mac’s terminals');
    expect(pairCard(pair({ step: 'waiting', role: 'adding' })).title).toBe('Now tap Allow on air');
    expect(pairCard(pair({ step: 'waiting', role: 'added' })).title).toBe('Now tap “It matches” on air');
  });
  it('every state has a way out', () => {
    for (const step of ['looking', 'connecting', 'compare', 'waiting', 'done', 'failed'] as const) {
      for (const role of ['adding', 'added'] as const) {
        const c = pairCard(pair({ step, role }));
        expect([c.no.act, c.yes?.act].some((a) => a === 'close' || a === 'cancel')).toBe(true);
        expect(c.yes?.act === 'confirm').toBe(step === 'compare'); // nothing else can be confirmed
      }
    }
  });
  it('the words around it', () => {
    expect(pairCard(pair({ step: 'failed', error: 'air said no' })).text).toBe('Air said no.');
    expect(pairCard(pair({ step: 'failed', error: 'It said no.' })).text).toBe('It said no.');
    expect([codeGroups('000123'), codeGroups('12')]).toEqual(['000 123', '12']);
    expect(macDetail({ name: 'air', status: 'offline', error: 'its address changed.' })).toBe('Its address changed.');
    expect(macDetail({ name: 'air', status: 'offline' })).toBe('Offline');
    expect(macDetail({ name: 'air', status: 'online', error: 'old' })).toBe('Connected');
    expect(pairNeeds('up')).toBeUndefined();
    expect(['off', 'starting', 'retrying'].every((t) => pairNeeds(t as 'off') !== undefined)).toBe(true);
  });

  it('the mock plays it through', () => {
    vi.useFakeTimers();
    try {
      let last: DeviceList | undefined;
      const m = new MockDevices((l) => { last = l; }, (ms, fn) => { setTimeout(fn, ms); });
      expect(m.handle({ op: 'pair', act: 'open' }).ok).toBe(true);
      vi.advanceTimersByTime(2500);
      const id = last!.pair!.found[0]!.id;
      m.handle({ op: 'pairAdd', mac: id });
      m.handle({ op: 'pair', act: 'cancel' }); // the attempt's timer must not bring it back
      vi.advanceTimersByTime(1000);
      expect(last!.pair!.step).toBe('looking');
      vi.advanceTimersByTime(2000);
      m.handle({ op: 'pairAdd', mac: id });
      vi.advanceTimersByTime(900);
      expect(m.handle({ op: 'pair', act: 'confirm', code: '000000' }).ok).toBe(false); // for a question that is gone
      m.handle({ op: 'pair', act: 'confirm', code: last!.pair!.code! });
      vi.advanceTimersByTime(3500);
      expect(last).toMatchObject({ macs: [{ name: 'air', status: 'online' }], pair: { step: 'done', role: 'adding' } });
      m.handle({ op: 'pair', act: 'close' });
      expect(last!.pair).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
