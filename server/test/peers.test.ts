import { EventEmitter, once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PaneInfo } from '@claudetrol/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { createCompositeActions, createCompositeStore, splitPaneId } from '../src/composite';
import { normalizePeerUrl, readPeers, removePeer, savePeer } from '../src/config';
import { createFilesService } from '../src/files/service';
import type { LocalHost } from '../src/files/host';
import { cleanPeerPanes, createPeerLink, type PeerLink } from '../src/peers';
import { MAX_SCREEN_BYTES } from '../src/poller';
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
