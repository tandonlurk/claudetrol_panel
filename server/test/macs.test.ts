// P20: adding and removing Macs while the server runs, with the network parts faked.
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAuth } from '../src/auth';
import { readPeers, saveHub, savePeer } from '../src/config';
import { createDevicesService } from '../src/devices';
import { createMacs, peerNameFor, type Macs } from '../src/link/macs';
import type { LinkService, LinkServiceOptions, Paired, Pairing, PairingOptions } from '../src/link/types';
import type { PeerLink } from '../src/peers';

const ID = (c: string): string => c.repeat(32);
const KEY = 'ab'.repeat(32);
const at = (n: number, url = `https://t${n}.trycloudflare.com`) => ({ url, at: n });
const paired = (over: Partial<Paired> = {}): Paired => ({ id: ID('1'), key: KEY, name: "Sam's Air", address: at(1), role: 'adding', ...over });

let dir: string;
let macs: Macs;
let linkOpts: LinkServiceOptions;
let pairOpts: PairingOptions;
let auth: ReturnType<typeof createAuth>;
const online = new Set<string>();
const links = { signIn: vi.fn(), sendRemove: vi.fn(async () => {}), address: () => at(9), stop: vi.fn(), start: vi.fn(async () => {}) };
const pairing = { open: vi.fn(async () => {}), close: vi.fn(), add: vi.fn(), confirm: vi.fn(), cancel: vi.fn(), state: () => undefined, onChange: () => () => {} };
const store = { addPeer: vi.fn(), removePeer: vi.fn() };
const files = { addPeer: vi.fn(), removePeer: vi.fn() };
let status: 'online' | 'offline';

const fakePeer = (o: { config: () => { name: string } | undefined }): PeerLink => Object.assign(new EventEmitter(), {
  name: o.config()!.name, status: () => ({ status }), reconnect: vi.fn(),
}) as unknown as PeerLink;

function make(): Macs {
  const m = createMacs({
    name: 'studio', auth, online: (id) => online.has(id), log: () => {}, createPeer: fakePeer as never,
    createLinks: (o) => { linkOpts = o; return links as unknown as LinkService; },
    createPairing: (o) => { pairOpts = o; return pairing as unknown as Pairing; },
  });
  m.attach({ store, files });
  return m;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ct-macs-'));
  process.env.CLAUDETROL_CONFIG_DIR = dir;
  auth = createAuth({ token: 'cd'.repeat(32) });
  status = 'online';
  online.clear();
  vi.clearAllMocks();
  macs = make();
});
afterEach(() => {
  delete process.env.CLAUDETROL_CONFIG_DIR;
  rmSync(dir, { recursive: true, force: true });
});

it('peerNameFor makes a usable, free prefix from any name', () => {
  expect(peerNameFor("Landon's MacBook Air", new Set())).toBe('landon-s-macbook-air');
  expect(peerNameFor('AIR', new Set(['air', 'air-2']))).toBe('air-3');
  expect(peerNameFor('🌨️ 雪', new Set())).toBe('mac');
  expect(peerNameFor('-'.repeat(4000), new Set())).toBe('mac');
  expect(peerNameFor('x'.repeat(4000), new Set(['x'.repeat(28)]))).toBe(`${'x'.repeat(28)}-2`);
});

describe('this Mac adds another', () => {
  it('saves it, shows it and starts it without a restart', () => {
    const seen = vi.fn();
    macs.onChange(seen);
    pairOpts.onPaired(paired());
    expect(readPeers().file.peers).toEqual([{ name: 'sam-s-air', id: ID('1'), key: KEY, ...at(1) }]);
    expect(store.addPeer).toHaveBeenCalledOnce();
    expect(files.addPeer).toHaveBeenCalledOnce();
    expect(macs.list().macs).toEqual([{ name: 'sam-s-air', status: 'online' }]);
    expect(seen).toHaveBeenCalled();
  });

  it('saves no address outside the allow-list', () => {
    expect(() => pairOpts.onPaired(paired({ address: at(1, 'https://evil.example') }))).toThrow('can’t be used');
    expect(() => pairOpts.onPaired(paired({ address: at(Date.now() + 3_600_000) }))).toThrow('clocks');
    expect(readPeers().file).toMatchObject({ peers: [], hubs: [] });
  });

  it('never takes the name of this Mac or of another one, and replaces the same Mac', () => {
    pairOpts.onPaired(paired({ name: 'studio' }));
    pairOpts.onPaired(paired({ name: 'studio', id: ID('2'), address: at(2) }));
    expect(readPeers().file.peers.map((p) => p.name)).toEqual(['studio-2', 'studio-3']);
    pairOpts.onPaired(paired({ name: 'studio', id: ID('3'), address: at(2) })); // at the address of the second
    expect(readPeers().file.peers.map((p) => [p.name, p.id])).toEqual([['studio-2', ID('1')], ['studio-3', ID('3')]]);
    expect(store.removePeer).toHaveBeenCalledWith('studio-3');
  });

  it('one that claims another\'s address doesn\'t inherit what that one may do (F114)', () => {
    pairOpts.onPaired(paired());
    savePeer({ ...readPeers().file.peers[0]!, share: true });
    pairOpts.onPaired(paired({ id: ID('2'), name: 'stranger' }));
    expect(readPeers().file.peers).toEqual([{ name: 'stranger', id: ID('2'), key: KEY, ...at(1) }]);
  });

  it('removing it stops it, forgets it and tells it', async () => {
    pairOpts.onPaired(paired());
    await macs.handle({ op: 'removeMac', name: 'sam-s-air' });
    expect(readPeers().file.peers).toEqual([]);
    expect(store.removePeer).toHaveBeenCalledWith('sam-s-air');
    expect(files.removePeer).toHaveBeenCalledWith('sam-s-air');
    expect(links.sendRemove).toHaveBeenCalledWith({ id: ID('1'), key: KEY, url: at(1).url });
    expect(() => macs.handle({ op: 'removeMac', name: 'sam-s-air' })).toThrow('no longer in this panel');
  });

  it('a Mac added with `npm run peer` can be removed too, with nobody to tell', async () => {
    savePeer({ name: 'old', url: 'http://old.local:7777', token: KEY });
    macs = make();
    expect(macs.peers.map((p) => p.name)).toEqual(['old']);
    await macs.handle({ op: 'removeMac', name: 'old' });
    expect(readPeers().file.peers).toEqual([]);
    expect(links.sendRemove).not.toHaveBeenCalled();
  });

  it('follows it to a new address, and drops it when it removes this Mac', () => {
    pairOpts.onPaired(paired());
    const peer = store.addPeer.mock.calls[0]![0] as { reconnect: ReturnType<typeof vi.fn> };
    linkOpts.onMoved({ id: ID('1'), role: 'peer' });
    expect(peer.reconnect).toHaveBeenCalledOnce();
    linkOpts.onRemoved({ id: ID('1'), role: 'peer' });
    expect(macs.list().macs).toEqual([]);
    expect(links.sendRemove).not.toHaveBeenCalled(); // it knows
  });
});

describe('another Mac adds this one', () => {
  const session = () => auth.login(true, 'a.trycloudflare.com', { link: ID('1'), device: { name: 'air', type: 'computer' } }).cookie.split(';')[0]!;

  it('lists it as a viewer, and removing it ends its session at once', async () => {
    pairOpts.onPaired(paired({ role: 'added', name: 'air' }));
    expect(store.addPeer).not.toHaveBeenCalled();
    expect(macs.list().viewers).toEqual([{ id: ID('1'), name: 'air', online: false }]);
    const cookie = session();
    online.add(ID('1'));
    expect(macs.list().viewers[0]!.online).toBe(true);
    await macs.handle({ op: 'removeViewer', id: ID('1') });
    expect(auth.isAuthed(cookie, 'a.trycloudflare.com')).toBe(false);
    expect(readPeers().file.hubs).toEqual([]);
    expect(links.sendRemove).toHaveBeenCalledWith({ id: ID('1'), key: KEY, url: at(1).url });
  });

  it('a linked Mac isn\'t listed as a device, and can\'t change who is signed in', async () => {
    const devices = createDevicesService({ auth });
    devices.useMacs(macs);
    pairOpts.onPaired(paired({ role: 'added' }));
    session();
    const id = auth.sessions()[0]!.id;
    expect(devices.list('x').devices).toEqual([]);
    for (const req of [{ op: 'invite' }, { op: 'list' }, { op: 'pair', act: 'open' }, { op: 'removeViewer', id: ID('1') }] as const) {
      await expect(devices.handle({ id: 'c', sessionId: id }, req)).rejects.toThrow('not allowed');
    }
    devices.opened(id);
    expect(devices.linkOnline(ID('1'))).toBe(true);
    devices.stop();
  });

  it('signing in again over a link replaces its old session', () => {
    const first = session();
    session();
    expect(auth.isAuthed(first, 'a.trycloudflare.com')).toBe(false);
    expect(auth.sessions()).toHaveLength(1);
  });
});

it('beacons for linked Macs that are away, in either direction, and for no others', () => {
  savePeer({ name: 'old', url: 'http://old.local:7777', token: KEY });
  saveHub({ id: ID('5'), key: KEY, name: 'air' });
  macs = make();
  status = 'offline';
  pairOpts.onPaired(paired());
  expect(linkOpts.unreachable()).toEqual([ID('1'), ID('5')]);
  status = 'online';
  online.add(ID('5'));
  expect(linkOpts.unreachable()).toEqual([]);
});

it('stops at 32 Macs, and says so', () => {
  for (let i = 0; i < 32; i++) saveHub({ id: i.toString(16).padStart(32, '0'), key: KEY, name: 'm' });
  expect(() => pairOpts.onPaired(paired({ role: 'added' }))).toThrow('Too many');
});
