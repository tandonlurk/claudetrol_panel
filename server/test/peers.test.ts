import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PaneInfo } from '@claudetrol/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCompositeActions, createCompositeStore, splitPaneId } from '../src/composite';
import { normalizePeerUrl, readPeers, removePeer, savePeer } from '../src/config';
import { cleanPeerPanes, type PeerLink } from '../src/peers';
import type { Actions, PaneStore, ScreenSnapshot } from '../src/types';
import { parseClientMessage } from '../src/ws';

const TOKEN = 'cd'.repeat(32);

function pane(id: string): PaneInfo {
  return {
    id, target: `0:1.${id.slice(1)}`, session: '0', window: 1, index: 0, title: 't', cwd: '/', command: 'zsh',
    kind: 'shell', cols: 80, rows: 24, active: true,
  };
}

function fakeStore(panes: PaneInfo[]): PaneStore {
  const ee = new EventEmitter() as PaneStore;
  Object.assign(ee, {
    start: async () => {}, stop: () => {}, getPanes: () => panes, getScreen: () => undefined,
    setInterest: vi.fn(), removeClient: vi.fn(), refresh: vi.fn(async () => undefined), applyHook: vi.fn(),
    hasPane: (id: string) => panes.some((p) => p.id === id),
  });
  return ee;
}

function fakePeer(name: string, panes: PaneInfo[]): PeerLink & { calls: unknown[][] } {
  const ee = new EventEmitter() as PeerLink & { calls: unknown[][] };
  const calls: unknown[][] = [];
  Object.assign(ee, {
    name, calls,
    status: () => ({ status: 'online' as const }),
    getPanes: () => panes,
    getScreen: (id: string): ScreenSnapshot | undefined => (id === '%1' ? { pane: id, seq: 7, lines: ['hi'] } : undefined),
    setInterest: (...a: unknown[]) => { calls.push(['interest', ...a]); },
    input: async (...a: unknown[]) => { calls.push(['input', ...a]); },
    keys: async (...a: unknown[]) => { calls.push(['keys', ...a]); },
    setMode: async () => ({ ok: true, mode: 'plan' as const }),
    history: async () => ({ lines: ['old'] }),
    start: () => { calls.push(['start']); }, stop: () => {},
  });
  return ee;
}

describe('splitPaneId', () => {
  it('splits a peer pane and leaves a local one alone', () => {
    expect(splitPaneId('air:%12')).toEqual({ host: 'air', pane: '%12' });
    expect(splitPaneId('%3')).toBeUndefined();
    expect(splitPaneId('Air:%3')).toBeUndefined();
    expect(splitPaneId('air:%3;')).toBeUndefined();
    expect(splitPaneId('a:b:%3')).toBeUndefined();
  });
});

describe('client messages', () => {
  it('accept a peer pane id and still refuse junk', () => {
    expect(parseClientMessage(JSON.stringify({ t: 'keys', id: '1', pane: 'air:%3', keys: ['Space'] })).ok).toBe(true);
    expect(parseClientMessage(JSON.stringify({ t: 'keys', id: '1', pane: 'air:%3;', keys: ['Enter'] })).ok).toBe(false);
    expect(parseClientMessage(JSON.stringify({ t: 'keys', id: '1', pane: '../x:%3', keys: ['Enter'] })).ok).toBe(false);
  });
});

describe('composite store', () => {
  it('lists both Macs, namespaced and labelled', () => {
    const air = fakePeer('air', [pane('%1')]);
    const store = createCompositeStore({ local: fakeStore([pane('%0')]), localName: 'studio', peers: [air] });
    expect(store.getPanes().map((p) => [p.id, p.host])).toEqual([['%0', undefined], ['air:%1', 'air']]);
    expect(store.getHosts()).toEqual([{ name: 'studio', local: true, status: 'online' }, { name: 'air', status: 'online' }]);
    expect(store.hasPane('air:%1')).toBe(true);
    expect(store.hasPane('air:%9')).toBe(false);
    expect(store.hasPane('nope:%1')).toBe(false);
    expect(store.getScreen('air:%1')).toEqual({ pane: 'air:%1', seq: 7, lines: ['hi'] });
  });

  it('prefixes screens and events from a peer, and re-emits panes when its status changes', () => {
    const air = fakePeer('air', [pane('%1')]);
    const store = createCompositeStore({ local: fakeStore([]), localName: 'studio', peers: [air] });
    const screens: ScreenSnapshot[] = [];
    const events: unknown[] = [];
    const lists: unknown[] = [];
    store.on('screen', (s) => screens.push(s));
    store.on('event', (e) => events.push(e));
    store.on('panes', (p) => lists.push(p));
    air.emit('screen', { pane: '%1', seq: 1, lines: [] });
    air.emit('event', { pane: '%1', kind: 'stopped', at: 5 });
    air.emit('status');
    expect(screens[0]!.pane).toBe('air:%1');
    expect(events[0]).toMatchObject({ pane: 'air:%1', kind: 'stopped' });
    expect(lists).toHaveLength(1);
  });

  it("gives each peer the union of the phones' interest in its own panes", () => {
    const air = fakePeer('air', [pane('%1'), pane('%2')]);
    const local = fakeStore([pane('%0')]);
    const store = createCompositeStore({ local, localName: 'studio', peers: [air] });
    store.setInterest('a', ['air:%1', '%0'], ['air:%2']);
    store.setInterest('b', [], ['air:%1']);
    expect(local.setInterest).toHaveBeenLastCalledWith('b', [], []);
    expect(air.calls.filter((c) => c[0] === 'interest').at(-1)).toEqual(['interest', ['%1'], ['%2']]);
    store.removeClient('a');
    expect(air.calls.filter((c) => c[0] === 'interest').at(-1)).toEqual(['interest', [], ['%1']]);
  });
});

describe('composite actions', () => {
  it('sends a peer pane to its peer with the peer\'s own id, and a local pane to this Mac', async () => {
    const air = fakePeer('air', [pane('%1')]);
    const local = {
      input: vi.fn(async () => {}), keys: vi.fn(async () => {}),
      setMode: vi.fn(), history: vi.fn(async () => ({ lines: [] })),
    } as unknown as Actions;
    const actions = createCompositeActions(local, [air]);
    await actions.input('air:%1', 'ls', true);
    await actions.keys('%0', ['Enter']);
    expect(air.calls).toContainEqual(['input', '%1', 'ls', true]);
    expect(local.input).not.toHaveBeenCalled();
    expect(local.keys).toHaveBeenCalledWith('%0', ['Enter']);
    expect(await actions.setMode('air:%1', 'plan')).toEqual({ ok: true, mode: 'plan' });
    expect((await actions.history('air:%1', 10)).lines).toEqual(['old']);
    expect(() => actions.keys('ghost:%1', ['Enter'])).toThrow('unknown host');
  });
});

describe('cleanPeerPanes', () => {
  it("drops malformed panes, a peer's own peers' panes, and a forged host label", () => {
    const out = cleanPeerPanes([
      { ...pane('%1'), host: 'evil' }, pane('far:%2'), { id: '%3' }, null, 'x', pane('%4;'),
    ]);
    expect(out.map((p) => p.id)).toEqual(['%1']);
    expect(out[0]!.host).toBeUndefined();
  });
});

describe('peers.json', () => {
  let dir: string;
  const prev = process.env.CLAUDETROL_CONFIG_DIR;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ct-peers-')); process.env.CLAUDETROL_CONFIG_DIR = dir; });
  afterEach(() => {
    if (prev === undefined) delete process.env.CLAUDETROL_CONFIG_DIR; else process.env.CLAUDETROL_CONFIG_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  });

  it('is empty when missing, and saves privately', () => {
    expect(readPeers().file.peers).toEqual([]);
    savePeer({ name: 'air', url: 'http://air.local:7777', token: TOKEN });
    expect(statSync(join(dir, 'peers.json')).mode & 0o077).toBe(0);
    expect(readPeers().file.peers).toEqual([{ name: 'air', url: 'http://air.local:7777', token: TOKEN }]);
    savePeer({ name: 'air', url: 'http://10.0.0.5:7777', token: TOKEN });
    expect(readPeers().file.peers).toHaveLength(1);
    expect(removePeer('air')).toBe(true);
    expect(removePeer('air')).toBe(false);
  });

  it('skips bad entries and says why', () => {
    savePeer({ name: 'ok', url: 'http://a:1', token: TOKEN });
    const file = join(dir, 'peers.json');
    const data = JSON.parse(readFileSync(file, 'utf8'));
    data.peers.push({ name: 'Bad Name', url: 'http://a', token: TOKEN }, { name: 'x', url: 'ftp://a', token: TOKEN },
      { name: 'y', url: 'http://a', token: 'short' }, { name: 'ok', url: 'http://b', token: TOKEN });
    writeFileSync(file, JSON.stringify(data));
    const { file: f, problems } = readPeers();
    expect(f.peers.map((p) => p.name)).toEqual(['ok']);
    expect(problems).toHaveLength(4);
  });

  it('keeps only the origin of a url', () => {
    expect(normalizePeerUrl('http://user:pw@air.local:7777/x?y#z')).toBe('http://air.local:7777');
    expect(normalizePeerUrl('javascript:alert(1)')).toBeUndefined();
    expect(normalizePeerUrl(5)).toBeUndefined();
  });
});

