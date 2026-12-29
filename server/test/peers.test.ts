import { execFileSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PaneInfo } from '@claudetrol/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { createAuth } from '../src/auth';
import { createCompositeActions, createCompositeStore, splitPaneId } from '../src/composite';
import { moveLink, normalizePeerUrl, readPeers, removeHub, removePeer, saveFilesConfig, saveHub, savePeer } from '../src/config';
import { createFilesService } from '../src/files/service';
import type { LocalHost } from '../src/files/host';
import { startFiles } from '../src/files';
import { createHostPolicy } from '../src/hosts';
import { createServer } from '../src/http';
import { CLOCK_ERROR } from '../src/link/messages';
import { cleanPeerPanes, createPeerLink, type PeerLink } from '../src/peers';
import { MAX_SCREEN_BYTES } from '../src/poller';
import type { Actions, PaneStore, ScreenSnapshot } from '../src/types';
import { parseClientMessage } from '../src/ws';

// startFiles would announce a test device to the real network.
vi.mock('../src/files/localsend/discovery', () => ({
  createDiscovery: () => ({ start: async () => {}, announce() {}, seen() {}, devices: () => [], stop() {} }),
}));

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

describe('adding and removing a Mac while running (P20)', () => {
  it('has no hosts list until there is a second Mac, nor after the last one goes', () => {
    const store = createCompositeStore({ local: fakeStore([pane('%0')]), localName: 'studio', peers: [] });
    expect(store.getHosts()).toBeUndefined();
    store.addPeer(fakePeer('air', []));
    expect(store.getHosts()).toHaveLength(2);
    store.removePeer('air');
    expect(store.getHosts()).toBeUndefined();
  });

  it('starts a peer added while running, and gives it what the phones already look at', async () => {
    const store = createCompositeStore({ local: fakeStore([]), localName: 'studio', peers: [] });
    const lists: PaneInfo[][] = [];
    store.on('panes', (p) => lists.push(p));
    const early = fakePeer('early', []);
    store.addPeer(early);
    expect(early.calls).not.toContainEqual(['start']);
    await store.start();
    expect(early.calls).toContainEqual(['start']);
    store.setInterest('a', ['air:%1'], []);
    const air = fakePeer('air', [pane('%1')]);
    store.addPeer(air);
    expect(air.calls).toEqual([['interest', ['%1'], []], ['start']]);
    expect(lists.at(-1)!.map((p) => p.id)).toEqual(['air:%1']);
    expect(store.peer('air')).toBe(air);
  });

  it('stops a removed peer, pushes the shorter list, and hears nothing from it again', () => {
    const air = fakePeer('air', [pane('%1')]);
    const stop = vi.spyOn(air, 'stop');
    const store = createCompositeStore({ local: fakeStore([pane('%0')]), localName: 'studio', peers: [air] });
    const lists: PaneInfo[][] = [];
    store.on('panes', (p) => lists.push(p));
    store.removePeer('nobody');
    expect(lists).toHaveLength(0);
    store.removePeer('air');
    expect(stop).toHaveBeenCalledOnce();
    expect(lists.map((l) => l.map((p) => p.id))).toEqual([['%0']]);
    expect(store.hasPane('air:%1')).toBe(false);
    air.emit('panes');
    air.emit('status');
    expect(lists).toHaveLength(1);
    expect(air.eventNames()).toEqual([]);
  });

  it('replaces a peer of the same name', () => {
    const old = fakePeer('air', []);
    const store = createCompositeStore({ local: fakeStore([]), localName: 'studio', peers: [old] });
    store.addPeer(fakePeer('air', [pane('%2')]));
    expect(old.eventNames()).toEqual([]);
    expect(store.getPanes().map((p) => p.id)).toEqual(['air:%2']);
  });
});

describe('composite actions', () => {
  it('sends a peer pane to its peer with the peer\'s own id, and a local pane to this Mac', async () => {
    const air = fakePeer('air', [pane('%1')]);
    const local = {
      input: vi.fn(async () => {}), keys: vi.fn(async () => {}),
      setMode: vi.fn(), history: vi.fn(async () => ({ lines: [] })),
    } as unknown as Actions;
    const actions = createCompositeActions(local, (name) => (name === 'air' ? air : undefined));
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

  it('keeps linked Macs, hubs and token peers apart, whichever of them changes (P20)', () => {
    const link = (n: string) => ({ id: n.repeat(32), key: n.repeat(64) });
    const air = { name: 'air', url: 'https://a.trycloudflare.com', ...link('a'), at: 5, share: true };
    const mini = { name: 'mini', url: 'http://10.0.0.5:7777', token: TOKEN };
    const hub = { ...link('b'), name: 'Studio', url: 'https://b.trycloudflare.com', at: 7 };
    writeFileSync(join(dir, 'peers.json'), JSON.stringify({ name: 'me', peers: [] }));
    savePeer(air);
    saveHub(hub);
    savePeer(mini);
    expect(readPeers()).toEqual({ file: { name: 'me', peers: [air, mini], hubs: [hub] }, problems: [] });

    expect(moveLink(air.id, 'https://a2.trycloudflare.com', 5)).toBe(false); // not newer
    expect(moveLink(air.id, 'https://a2.trycloudflare.com', 6)).toBe('peer');
    expect(moveLink(hub.id, 'https://b2.trycloudflare.com', 8)).toBe('hub');
    expect(moveLink('c'.repeat(32), 'https://c.trycloudflare.com', 9)).toBe(false);
    const moved = { ...air, url: 'https://a2.trycloudflare.com', at: 6 };
    expect(readPeers().file.peers).toContainEqual(moved);

    expect(removeHub(hub.id)).toBe(true);
    expect(removeHub(hub.id)).toBe(false);
    saveHub(hub);
    expect(removePeer('mini')).toBe(true);
    expect(readPeers().file).toEqual({ name: 'me', peers: [moved], hubs: [hub] });
    expect(statSync(join(dir, 'peers.json')).mode & 0o077).toBe(0);
  });

  it('npm run peer handles a Mac that was added in the app, and leaves the hubs alone', () => {
    const cli = (...a: string[]): string => execFileSync(process.execPath, ['--import', 'tsx', '../scripts/peer.ts', ...a], { encoding: 'utf8' });
    const air = { name: 'air', url: 'https://a.trycloudflare.com', id: 'a'.repeat(32), key: 'a'.repeat(64), at: 5 };
    const hub = { id: 'b'.repeat(32), key: 'b'.repeat(64), name: 'Studio' };
    savePeer(air);
    saveHub(hub);
    cli('share', 'air', 'on');
    expect(readPeers().file).toEqual({ peers: [{ ...air, share: true }], hubs: [hub] });
    const listed = cli('list');
    expect(listed).toContain('added in the app');
    expect(listed).not.toContain(air.key);
    cli('add', 'air', 'http://10.0.0.5:7777', TOKEN);
    expect(readPeers().file).toEqual({ peers: [{ name: 'air', url: 'http://10.0.0.5:7777', token: TOKEN, share: true }], hubs: [hub] });
    savePeer(air);
    expect(cli('remove', 'air')).toContain('remove it there too');
    expect(readPeers().file).toEqual({ peers: [], hubs: [hub] });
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


describe('files of a Mac added while running (P20)', () => {
  it('adds and removes it without leaving a listener', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ct-pf-'));
    const env = { CLAUDETROL_CONFIG_DIR: join(root, 'c'), CLAUDETROL_FILES_ROOT: join(root, 'home'), CLAUDETROL_FILES_BIND: '127.0.0.1' };
    mkdirSync(env.CLAUDETROL_FILES_ROOT);
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    saveFilesConfig({ enabled: true, port: 0 });
    const files = await startFiles({ name: 'studio', peers: [], log: () => {} });
    try {
      const names = async () => ((await files.service.handle({ op: 'devices' })) as { name: string }[]).map((d) => d.name);
      const make = () => Object.assign(fakePeer('air', []), { hasFiles: () => true, transfers: () => undefined, serveFiles: vi.fn() });
      const air = make();
      files.addPeer(air);
      expect(air.serveFiles).toHaveBeenCalledOnce();
      expect(await names()).toEqual(['studio', 'air']);
      const again = make();
      files.addPeer(again);
      expect(air.eventNames()).toEqual([]);
      expect(await names()).toEqual(['studio', 'air']);
      files.removePeer('air');
      files.removePeer('air');
      expect(again.eventNames()).toEqual([]);
      expect(await names()).toEqual(['studio']);
    } finally {
      await files.service.stop();
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('two servers that list each other', () => {
  /** A real server over a fake tmux, and its link to the other one. */
  async function mac(name: string, token: string, other: () => { name: string; url: string; token: string }) {
    let panes = [pane('%1')];
    const local = fakeStore([]);
    Object.assign(local, { getPanes: () => panes });
    const link = createPeerLink({ config: other, log: () => {} });
    const store = createCompositeStore({ local, localName: name, peers: [link] });
    const files = createFilesService({ name, requests: () => [], discovery: { announce() {}, devices: () => [] }, stop: async () => {} } as unknown as LocalHost);
    link.on('transfers', () => files.touched());
    let sent = 0;
    for (const e of [store, link, files]) for (const n of ['panes', 'transfers']) e.on(n, () => { sent++; });
    const server = createServer({
      store, files, auth: createAuth({ token }), hosts: createHostPolicy({ bindHost: '127.0.0.1' }), actions: {} as Actions,
      hookSecret: 'x', serverVersion: '1', parseHookRequest: () => ({ ok: false, status: 400, error: 'no' }), staticDir: '/nowhere', memesDir: '/nowhere',
    });
    const port = await server.listen(0, '127.0.0.1');
    return {
      link, store, server, url: `http://127.0.0.1:${port}`, sent: () => sent,
      change(title: string) { panes = [{ ...pane('%1'), title }]; local.emit('panes', panes); },
    };
  }

  it('pass a change on once, then go quiet', async () => {
    const macs: Record<string, Awaited<ReturnType<typeof mac>>> = {};
    macs.a = await mac('a', 'aa'.repeat(32), () => ({ name: 'b', url: macs.b?.url ?? 'http://127.0.0.1:1', token: 'bb'.repeat(32) }));
    macs.b = await mac('b', 'bb'.repeat(32), () => ({ name: 'a', url: macs.a?.url ?? 'http://127.0.0.1:1', token: 'aa'.repeat(32) }));
    const { a, b } = macs as { a: typeof macs.a; b: typeof macs.b };
    try {
      await a.store.start();
      await b.store.start();
      await vi.waitFor(() => expect([a.link.status().status, b.link.status().status]).toEqual(['online', 'online']));
      a.change('new title');
      await vi.waitFor(() => expect(b.store.getPanes().find((p) => p.id === 'a:%1')?.title).toBe('new title'));
      await new Promise((r) => setTimeout(r, 600)); // past the files service's timer (EMIT_MS)
      const before = a.sent() + b.sent();
      await new Promise((r) => setTimeout(r, 200));
      expect(a.sent() + b.sent() - before).toBe(0);
      expect(a.sent() + b.sent()).toBeLessThan(30);
    } finally {
      a.store.stop();
      b.store.stop();
      await Promise.all([a.server.close(), b.server.close()]);
    }
  });
});

describe('a Mac added in the app (P20)', () => {
  const linked = { name: 'air', id: '1'.repeat(32), key: '2'.repeat(64) };
  const stops: (() => void)[] = [];
  afterEach(() => { for (const f of stops.splice(0)) f(); });

  /** A peer that only does /ws, and counts the sign-ins its link made. */
  async function linkTo(signIn: (n: number) => Promise<{ cookie: string; key?: string }>, retryMs = 60_000) {
    const server = http.createServer((_q, res) => { res.writeHead(500); res.end(); });
    const wss = new WebSocketServer({ server });
    wss.on('connection', (ws) => ws.send(JSON.stringify({ t: 'hello', protocol: 1, serverVersion: 'x', panes: [pane('%1')] })));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    let url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const asked: unknown[] = [];
    const link = createPeerLink({
      config: () => ({ ...linked, url }), log: () => {}, retryMs: () => retryMs,
      signIn: (peer, signal) => {
        asked.push(peer);
        expect(signal).toBeInstanceOf(AbortSignal);
        return signIn(asked.length);
      },
    });
    stops.push(() => { link.stop(); for (const c of wss.clients) c.terminate(); server.close(); });
    return { link, wss, asked, url: () => url, move: (to: string) => { url = to; } };
  }
  const status = (l: PeerLink, st: string) => vi.waitFor(() => expect(l.status().status).toBe(st));

  it('signs in over the link, not with a token', async () => {
    const t = await linkTo(async () => ({ cookie: 'ct_auth=x' }));
    t.link.start();
    await status(t.link, 'online');
    expect(t.asked).toEqual([{ id: linked.id, key: linked.key, url: t.url() }]);
    expect(t.link.getPanes().map((p) => p.id)).toEqual(['%1']);
  });

  it('says what to do when it fails, without the words of the older way', async () => {
    const fails: [unknown, string, RegExp][] = [
      [Object.assign(new Error('no'), { refused: true }), 'unauthorized', /no longer has this Mac on its list\. Add it again/],
      [Object.assign(new Error('too many attempts'), { refused: true }), 'unauthorized', /too many sign-in attempts/],
      [Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }), 'offline', /^Its address changed while you were apart\. Put both Macs on the same network once\.$/],
      [Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }), 'offline', /address changed/],
      [new Error('answered 530'), 'offline', /address changed/],
      [Object.assign(new TypeError('fetch failed'), { cause: { code: 'EAI_AGAIN' } }), 'offline', /This Mac can’t reach the internet/],
      [new DOMException('timed out', 'TimeoutError'), 'offline', /in time/],
      [new Error(CLOCK_ERROR), 'offline', /clocks/],
    ];
    for (const [err, st, text] of fails) {
      const t = await linkTo(async () => { throw err; });
      t.link.start();
      await status(t.link, st);
      expect(t.link.status().error).toMatch(text);
      expect(t.link.status().error).not.toMatch(/token|--host/);
    }
  });

  it('reconnect() goes to the new address at once, whatever the backoff and the old socket', async () => {
    const t = await linkTo(async (n) => { if (n === 1) throw new Error('gone'); return { cookie: 'ct_auth=x' }; });
    const good = t.url();
    t.move('http://127.0.0.1:1');
    t.link.start();
    await status(t.link, 'offline');
    t.move(good);
    t.link.reconnect();
    await status(t.link, 'online');
    expect(t.asked.map((a) => (a as { url: string }).url)).toEqual(['http://127.0.0.1:1', good]);

    const seen: string[] = [];
    t.link.on('status', () => seen.push(t.link.status().status));
    t.link.reconnect();
    await vi.waitFor(() => expect(seen).toEqual(['connecting', 'online']));
    await vi.waitFor(() => expect(t.wss.clients.size).toBe(1)); // the old socket is gone
    t.link.stop();
    t.link.reconnect();
    expect(t.asked).toHaveLength(3);
  });

  it('a sign-in that reconnect() overtook changes nothing when it ends', async () => {
    let fail = (_e: Error): void => {};
    const t = await linkTo((n) => (n === 1 ? new Promise((_r, no) => { fail = no; }) : Promise.resolve({ cookie: 'ct_auth=x' })));
    t.link.start();
    t.link.reconnect();
    await status(t.link, 'online');
    fail(Object.assign(new Error('late'), { refused: true }));
    await new Promise((r) => setTimeout(r, 20));
    expect(t.link.status()).toEqual({ status: 'online' });
    expect(t.asked).toHaveLength(2);
  });
});

/** `[[[[…]]]]`, far deeper than JSON.stringify can go. */
const DEEP = '['.repeat(100_000) + ']'.repeat(100_000);

/** A peer that says whatever a test tells it to. */
async function scriptedPeer(opts: { share?: boolean } = {}) {
  const server = http.createServer((_q, res) => { res.writeHead(303, { 'Set-Cookie': 'ct_auth=x', Location: '/' }); res.end(); });
  const wss = new WebSocketServer({ server });
  const got: Record<string, any>[] = [];
  let sock: WebSocket | undefined;
  wss.on('connection', (ws) => {
    sock = ws;
    ws.on('message', (d) => got.push(JSON.parse(String(d))));
    ws.send(JSON.stringify({ t: 'hello', protocol: 1, serverVersion: 'x', panes: [pane('%1')], features: ['files'] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const logs: string[] = [];
  const link = createPeerLink({
    config: () => ({ name: 'air', url, token: TOKEN, ...(opts.share ? { share: true } : {}) }), log: (m) => logs.push(m),
  });
  return {
    link, got, logs,
    send: (v: unknown) => sock!.send(typeof v === 'string' ? v : JSON.stringify(v)),
    /** Resolves once everything sent so far has been handled. */
    async settled() {
      const seen = once(link, 'event');
      sock!.send(JSON.stringify({ t: 'event', pane: '%1', kind: 'stopped', at: 1 }));
      await seen;
    },
    async online() { link.start(); await vi.waitFor(() => expect(link.status().status).toBe('online')); },
    close() {
      link.stop();
      for (const c of wss.clients) c.terminate();
      server.close();
    },
  };
}

describe('what a peer sends (F60)', () => {
  let peer: Awaited<ReturnType<typeof scriptedPeer>>;
  afterEach(() => peer.close());
  const local = { name: 'studio', requests: () => [], discovery: { announce() {}, devices: () => [] }, stop: async () => {} } as unknown as LocalHost;
  const snapshotOf = () => {
    const service = createFilesService(local);
    service.addRemote({ name: 'air', direct: true, device: () => ({ status: 'online' }), call: (async () => ({})) as never, transfers: () => peer.link.transfers() });
    return service.snapshot();
  };

  it('ignores a frame that is not an object', async () => {
    peer = await scriptedPeer();
    await peer.online();
    for (const frame of ['null', '5', '"x"', '[]', 'true', '{']) peer.send(frame);
    await peer.settled();
    expect(peer.link.status().status).toBe('online');
  });

  it('rebuilds panes: extras and wrong types are dropped, known fields stay', async () => {
    peer = await scriptedPeer();
    await peer.online();
    const full: PaneInfo = {
      ...pane('%2'), kind: 'claude', left: 1, top: 2, windowActive: true, agent: 'codex', busy: true,
      claude: { state: 'idle', mode: 'plan', alert: { kind: 'limit', text: 'x' }, sessionId: 's', lastEventAt: 5 },
    };
    peer.send(`{"t":"panes","panes":[${JSON.stringify(full)},
      {"id":"%3","kind":"shell","cols":1,"rows":1,"x":${DEEP},"title":${DEEP},"claude":{"state":{"toString":1},"extra":${DEEP}}},
      {"id":"%4","kind":"shell","cols":1e999,"rows":1}]}`);
    await peer.settled();
    const panes = peer.link.getPanes();
    expect(panes[0]).toEqual(full);
    expect(panes.map((p) => p.id)).toEqual(['%2', '%3']);
    expect(panes[1]).toMatchObject({ title: '', claude: { state: 'unknown', mode: 'unknown' } });
    expect(JSON.stringify(panes).length).toBeLessThan(2000);
  });

  it('keeps only strings in screens, events and acks', async () => {
    peer = await scriptedPeer();
    await peer.online();
    const events: unknown[] = [];
    peer.link.on('event', (e) => events.push(e));
    peer.send(`{"t":"screen","pane":"%1","lines":["a",${DEEP}],"cursor":{"x":${DEEP},"y":1}}`);
    peer.send(`{"t":"event","pane":"%1","kind":"notification","message":${DEEP},"at":{"toString":1}}`);
    await peer.settled();
    expect(peer.link.getScreen('%1')).toEqual({ pane: '%1', seq: 1, lines: ['a', ''] });
    expect(() => JSON.stringify(events)).not.toThrow();

    const mode = peer.link.setMode('%1', 'plan');
    const asked = await vi.waitFor(() => { const m = peer.got.find((x) => x.t === 'setMode'); expect(m).toBeDefined(); return m!; });
    peer.send(`{"t":"ack","id":"${asked.id}","ok":false,"error":{"toString":1},"mode":${DEEP}}`);
    expect(await mode).toEqual({ ok: false, mode: 'unknown' });
  });

  it('turns a file error of the wrong type into a plain one', async () => {
    peer = await scriptedPeer();
    await peer.online();
    const reply = peer.link.files({ op: 'list', host: 'air', path: '' });
    const asked = await vi.waitFor(() => { const m = peer.got.find((x) => x.t === 'files'); expect(m).toBeDefined(); return m!; });
    peer.send(`{"t":"filesReply","id":"${asked.id}","ok":false,"code":${DEEP},"error":{"toString":1}}`);
    await expect(reply).rejects.toMatchObject({ code: 'failed', message: 'failed' });
  });

  it('drops a malformed transfer or prompt and keeps the good ones', async () => {
    peer = await scriptedPeer();
    await peer.online();
    const good = { id: 'ok', from: 'a', to: 'b', title: 't', files: 1, bytes: 2, done: 2, state: 'done', by: 'agent', startedAt: 1, endedAt: 2, saved: ['/x'], error: 'e' };
    const ask = { id: 'r', host: 'a', device: 'd', names: ['n'], files: 1, bytes: 1, expiresAt: 9 };
    peer.send(`{"t":"transfers","self":"a","requests":[${JSON.stringify(ask)},null,{"id":"bad","expiresAt":{"valueOf":1}}],"transfers":[
      ${JSON.stringify(good)},
      {"id":"sort","state":"done","startedAt":{"valueOf":1,"toString":1}},
      {"id":"deep","state":"done","startedAt":3,"x":${DEEP},"title":${DEEP},"saved":[${DEEP}]},
      null]}`);
    await peer.settled();
    const t = peer.link.transfers()!;
    expect(t.transfers[0]).toEqual(good);
    expect(t.transfers.map((x) => x.id)).toEqual(['ok', 'deep']);
    expect(t.requests).toEqual([ask]);
    const snap = snapshotOf();
    expect(() => JSON.stringify(snap)).not.toThrow();
    expect(snap.transfers.map((x) => x.id)).toEqual(['air:deep', 'air:ok']);
  });

  it("keeps only a little of a transfer's `saved` list (F80)", async () => {
    peer = await scriptedPeer();
    await peer.online();
    const saved = Array.from({ length: 200 }, () => 'x'.repeat(4000));
    peer.send({ t: 'transfers', self: 'a', requests: [], transfers: [{ id: '1', state: 'done', startedAt: 1, saved }] });
    await peer.settled();
    expect(peer.link.transfers()!.transfers[0]!.saved!.join('').length).toBeLessThanOrEqual(32_000);
  });

  it('survives a listener that throws on what it was given', async () => {
    peer = await scriptedPeer();
    await peer.online();
    peer.link.once('screen', () => { throw new Error('boom'); });
    peer.send({ t: 'screen', pane: '%1', lines: [] });
    await peer.settled();
    expect(peer.logs.join('\n')).toContain('ignored a bad message (boom)');
  });

  it('rejects an aborted history at once, and its late reply does not go to the next request (F20)', async () => {
    peer = await scriptedPeer();
    await peer.online();
    const asked = () => peer.got.filter((m) => (m as { t: string }).t === 'history') as { id: string }[];
    const gone = new AbortController();
    const first = peer.link.history('%1', 5000, gone.signal);
    await vi.waitFor(() => expect(asked()).toHaveLength(1));
    gone.abort();
    await expect(first).rejects.toThrow('cancelled');
    const second = peer.link.history('%1', 2000);
    await vi.waitFor(() => expect(asked()).toHaveLength(2));
    const reply = (i: number, text: string, extra = {}) => {
      peer.send({ t: 'screen', pane: '%1', seq: 1, lines: [text], history: true, ...extra });
      peer.send({ t: 'ack', id: asked()[i]!.id, ok: true });
    };
    reply(0, 'for the first', { truncated: true });
    reply(1, 'for the second');
    await expect(second).resolves.toEqual({ lines: ['for the second'] });
    await expect(peer.link.history('%1', 10, AbortSignal.abort())).rejects.toThrow('cancelled');
    expect(asked()).toHaveLength(2);
  });

  it('keeps truncated, and caps the screen of a peer that does not (F20)', async () => {
    peer = await scriptedPeer();
    await peer.online();
    const work = peer.link.history('%1', 100);
    await vi.waitFor(() => expect(peer.got.some((m) => (m as { t: string }).t === 'history')).toBe(true));
    const { id } = peer.got.find((m) => (m as { t: string }).t === 'history') as { id: string };
    peer.send({ t: 'screen', pane: '%1', seq: 1, lines: ['new'], history: true, truncated: true });
    peer.send({ t: 'ack', id, ok: true });
    await expect(work).resolves.toEqual({ lines: ['new'], truncated: true });

    peer.send({ t: 'screen', pane: '%1', lines: ['tail'], truncated: true });
    await peer.settled();
    expect(peer.link.getScreen('%1')).toMatchObject({ lines: ['tail'], truncated: true });
    peer.send({ t: 'screen', pane: '%1', lines: ['x'.repeat(MAX_SCREEN_BYTES), 'newest'], cursor: { x: 0, y: 1 } });
    await peer.settled();
    expect(peer.link.getScreen('%1')).toMatchObject({ lines: ['newest'], cursor: { x: 0, y: 0 }, truncated: true });
  });

  it('keeps screens only for panes in its list (F64)', async () => {
    peer = await scriptedPeer();
    await peer.online();
    peer.send({ t: 'screen', pane: '%999', lines: ['x'] });
    peer.send({ t: 'screen', pane: '%1', lines: ['y'] });
    await peer.settled();
    expect(peer.link.getScreen('%999')).toBeUndefined();
    expect(peer.link.getScreen('%1')).toBeDefined();
    peer.send({ t: 'panes', panes: [] });
    await peer.settled();
    expect(peer.link.getScreen('%1')).toBeUndefined();
  });

  it('logs, with clean text, when a shared peer makes this Mac send files (F63)', async () => {
    peer = await scriptedPeer({ share: true });
    peer.link.serveFiles('studio', async () => ({ job: 'j' }));
    await peer.online();
    const ticket = { id: 't', addresses: ['10.0.0.9', '127.0.0.1'], port: 4000, fingerprint: 'A'.repeat(64) };
    const path = 'Documents/a\n\u001b[2Jb.txt';
    peer.send({ t: 'filesCall', id: '1', req: { op: 'host.push', files: [{ name: 'a', path, size: 1 }], ticket } });
    await vi.waitFor(() => expect(peer.got.find((m) => m.t === 'filesResult')).toMatchObject({ ok: true }));
    const line = peer.logs.find((l) => l.includes('asked this Mac to send'))!;
    expect(line).toContain('1 file(s) to 10.0.0.9 or 127.0.0.1 port 4000: Documents/a');
    expect(line).not.toMatch(/[\n\u001b]/);
  });
});
