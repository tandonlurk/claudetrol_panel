import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { ClaudeMode, Key, PaneInfo, ServerMsg, SettableMode } from '@claudetrol/shared';
import { createAuth } from '../src/auth';
import { MAX_QUEUE_DEPTH } from '../src/actions';
import { createServer, type ClaudetrolServer, type ServerOptions } from '../src/http';
import type { FilesService, RemoteHost } from '../src/files/service';
import { attachWebSocket, historyReplyJson, MAX_HISTORY_REPLY_BYTES, originAllowed, parseClientMessage } from '../src/ws';
import { createHostPolicy } from '../src/hosts';
import type { Actions, Capture, HookEvent, PaneStore, ScreenSnapshot, ServerDeps, SetModeResult } from '../src/types';

const TOKEN = 'ef'.repeat(32);

const PANES: PaneInfo[] = [
  { id: '%0', target: '0:1.1', session: '0', window: 1, index: 1, title: '✳ Claude', cwd: '/tmp', command: 'claude',
    kind: 'claude', cols: 100, rows: 30, active: true, claude: { state: 'idle', mode: 'default' } },
  { id: '%1', target: '0:1.2', session: '0', window: 1, index: 2, title: 'zsh', cwd: '/tmp', command: 'zsh',
    kind: 'shell', cols: 100, rows: 30, active: false },
];

class FakeStore extends EventEmitter implements PaneStore {
  screens = new Map<string, ScreenSnapshot>([
    ['%0', { pane: '%0', seq: 7, lines: ['hello from %0'], cursor: { x: 1, y: 2 } }],
    ['%1', { pane: '%1', seq: 3, lines: ['$ '] }],
  ]);
  interest = new Map<string, { live: string[]; preview: string[] }>();
  removed: string[] = [];
  async start() {}
  stop() {}
  getPanes() { return PANES; }
  getScreen(p: string) { return this.screens.get(p); }
  setInterest(id: string, live: string[], preview: string[]) { this.interest.set(id, { live, preview }); }
  removeClient(id: string) { this.removed.push(id); this.interest.delete(id); }
  async refresh() { return undefined; }
  applyHook(_ev: HookEvent) {}
  hasPane(p: string) { return PANES.some((x) => x.id === p); }
}

class FakeActions implements Actions {
  calls: unknown[][] = [];
  failWith: Error | undefined;
  setModeResult: SetModeResult = { ok: true, mode: 'plan' };
  history_: Capture = { lines: ['old 1', 'old 2', 'visible'] };
  /** The signal of each history call. */
  signals: (AbortSignal | undefined)[] = [];
  /** If set, history waits for it, then rejects 'cancelled' if the signal aborted, as actions.ts does at its turn. */
  historyGate: Promise<void> | undefined;
  private maybeFail() { if (this.failWith) throw this.failWith; }
  async input(pane: string, text: string, submit: boolean) { this.calls.push(['input', pane, text, submit]); this.maybeFail(); }
  async keys(pane: string, keys: Key[]) { this.calls.push(['keys', pane, keys]); this.maybeFail(); }
  async setMode(pane: string, mode: SettableMode) { this.calls.push(['setMode', pane, mode]); this.maybeFail(); return this.setModeResult; }
  async history(pane: string, lines: number, signal?: AbortSignal) {
    this.calls.push(['history', pane, lines]);
    this.signals.push(signal);
    if (this.historyGate) {
      await this.historyGate;
      if (signal?.aborted) throw new Error('cancelled');
    }
    this.maybeFail();
    return this.history_;
  }
}

let tmp: string;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'ct-ws-'));
  process.env.CLAUDETROL_CONFIG_DIR = tmp;
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

let srv: ClaudetrolServer;
let port: number;
let store: FakeStore;
let actions: FakeActions;
let cookie: string;
let auth: ReturnType<typeof createAuth>;
const open: WebSocket[] = [];

async function startServer(opts: ServerOptions = {}, extraDeps: Partial<ServerDeps> = {}) {
  store = new FakeStore();
  actions = new FakeActions();
  auth = (extraDeps.auth as ReturnType<typeof createAuth> | undefined) ?? createAuth({ token: TOKEN });
  cookie = auth.cookie(false).split(';')[0]!;
  srv = createServer({
    store, actions, auth, hookSecret: 'x', parseHookRequest: () => ({ ok: false, status: 400, error: 'no' }),
    staticDir: join(tmp, 'dist'), serverVersion: '1.2.3', ...extraDeps,
  }, opts);
  port = await srv.listen(0, '127.0.0.1');
}

beforeEach(async () => {
  await startServer();
});

afterEach(async () => {
  for (const ws of open.splice(0)) ws.terminate();
  await srv.close();
});

class TestClient {
  msgs: ServerMsg[] = [];
  /** Size on the wire of each message in `msgs`, in bytes. */
  bytes: number[] = [];
  private waiters: { pred: (m: ServerMsg) => boolean; res: (m: ServerMsg) => void }[] = [];
  closed: Promise<number>;
  constructor(public ws: WebSocket) {
    ws.on('message', (data) => {
      const m = JSON.parse(String(data)) as ServerMsg;
      this.bytes.push(Buffer.isBuffer(data) ? data.length : Buffer.byteLength(String(data)));
      this.msgs.push(m);
      this.waiters = this.waiters.filter((w) => (w.pred(m) ? (w.res(m), false) : true));
    });
    this.closed = new Promise((res) => ws.on('close', (code) => res(code)));
  }
  send(m: unknown) { this.ws.send(typeof m === 'string' ? m : JSON.stringify(m)); }
  /** First matching message, including ones already received. */
  next<T extends ServerMsg['t']>(t: T, pred: (m: Extract<ServerMsg, { t: T }>) => boolean = () => true, ms = 2000) {
    type M = Extract<ServerMsg, { t: T }>;
    const match = (m: ServerMsg): boolean => m.t === t && pred(m as M);
    const found = this.msgs.find(match);
    if (found) return Promise.resolve(found as M);
    return new Promise<M>((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`timed out waiting for ${t}; got ${JSON.stringify(this.msgs)}`)), ms);
      this.waiters.push({ pred: match, res: (m) => { clearTimeout(timer); res(m as M); } });
    });
  }
  ack(id: string) { return this.next('ack', (a) => a.id === id); }
  /** Round-trip a ping so everything the server sent before has arrived. */
  async sync() {
    const before = this.msgs.filter((m) => m.t === 'pong').length;
    this.send({ t: 'ping' });
    await new Promise<void>((res, rej) => {
      const timer = setTimeout(() => rej(new Error('no pong')), 2000);
      const check = () => {
        if (this.msgs.filter((m) => m.t === 'pong').length > before) { clearTimeout(timer); res(); } else setTimeout(check, 5);
      };
      check();
    });
  }
  count(pred: (m: ServerMsg) => boolean) { return this.msgs.filter(pred).length; }
}

function connect(headers: Record<string, string>): Promise<TestClient> {
  return new Promise((res, rej) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
    open.push(ws);
    const c = new TestClient(ws);
    ws.once('open', () => res(c));
    ws.once('error', rej);
  });
}

const goodHeaders = () => ({ cookie, origin: `http://127.0.0.1:${port}` });
const client = () => connect(goodHeaders());

async function until(pred: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A line of `cells` cells, each with its own 24-bit foreground and background (an image-to-ANSI pane, SECURITY-REVIEW R35). */
function denseLine(n: number, cells = 118): string {
  let s = String(n).padStart(4, '0');
  for (let i = 0; i < cells; i++) {
    const v = (n * 31 + i * 7) % 256;
    s += `\x1b[38;2;${v};${255 - v};${(v * 3) % 256}m\x1b[48;2;${(v * 5) % 256};${v};${(v * 11) % 256}m▀`;
  }
  return `${s}\x1b[0m`;
}

/** What the real store does on a change: the snapshot becomes the pane's latest, then it's emitted. */
function emitScreen(s: ScreenSnapshot): void {
  store.screens.set(s.pane, s);
  store.emit('screen', s);
}

/** Stops reading the client's socket until resumed, so the server's send buffer fills up. */
function stall(c: TestClient): { resume(): void } {
  const sock = (c.ws as unknown as { _socket: { pause(): void; resume(): void } })._socket;
  sock.pause();
  return sock;
}

const screens = (c: TestClient, pane: string) =>
  c.msgs.filter((m): m is Extract<ServerMsg, { t: 'screen' }> => m.t === 'screen' && m.pane === pane && !m.history);

/** Status code of a failed upgrade. */
async function upgradeStatus(headers: Record<string, string>, path = '/ws'): Promise<number | string> {
  return new Promise((res) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
    open.push(ws);
    ws.once('open', () => res('open'));
    ws.once('error', (err) => {
      const m = /Unexpected server response: (\d+)/.exec(err.message);
      res(m ? Number(m[1]) : err.message);
    });
  });
}

describe('upgrade', () => {
  it('no cookie → 401', async () => {
    expect(await upgradeStatus({ origin: `http://127.0.0.1:${port}` })).toBe(401);
  });

  it('bad cookie → 401', async () => {
    expect(await upgradeStatus({ cookie: 'ct_auth=00', origin: `http://127.0.0.1:${port}` })).toBe(401);
  });

  it('foreign or missing Origin → 403', async () => {
    expect(await upgradeStatus({ cookie, origin: 'https://evil.example' })).toBe(403);
    expect(await upgradeStatus({ cookie, origin: `http://127.0.0.1:${port + 1}.evil.example` })).toBe(403);
    expect(await upgradeStatus({ cookie })).toBe(403);
    expect(await upgradeStatus({ cookie, origin: 'null' })).toBe(403);
  });

  it('loopback Origin on a different port is rejected (local page hijack, SECURITY-REVIEW F1)', async () => {
    expect(await upgradeStatus({ cookie, origin: 'http://localhost:5173' })).toBe(403);
    expect(await upgradeStatus({ cookie, origin: 'http://127.0.0.1:5173' })).toBe(403);
  });

  it('Vite dev proxy (Host kept as localhost:5173) is allowed', async () => {
    expect(await upgradeStatus({ cookie, origin: 'http://localhost:5173', host: 'localhost:5173' })).toBe('open');
  });

  it('Origin matching a non-loopback Host is allowed', async () => {
    await srv.close();
    await startServer({}, { hosts: createHostPolicy({ bindHost: '127.0.0.1', extraHosts: ['abc-def.trycloudflare.com', 'other.trycloudflare.com'] }) });
    expect(await upgradeStatus({ cookie, origin: 'https://abc-def.trycloudflare.com', host: 'abc-def.trycloudflare.com' })).toBe('open');
    expect(await upgradeStatus({ cookie, origin: 'https://abc-def.trycloudflare.com', host: 'other.trycloudflare.com' })).toBe(403);
  });

  it('a Host that is not ours → 421 before anything else (DNS rebinding, SECURITY-REVIEW F10)', async () => {
    for (const host of ['rebind.attacker.example', `rebind.attacker.example:${port}`, 'abc-def.trycloudflare.com']) {
      expect(await upgradeStatus({ cookie, origin: `http://${host}`, host }), host).toBe(421);
      expect(await upgradeStatus({ origin: `http://${host}`, host }), `${host} no cookie`).toBe(421);
    }
    // Rejected hosts never reach the rate limiter: our own client still gets a normal 401 for a wrong cookie.
    for (let i = 0; i < 15; i++) await upgradeStatus({ cookie: 'ct_auth=00', origin: 'http://evil.example', host: 'evil.example' });
    expect(await upgradeStatus({ cookie: 'ct_auth=00', origin: `http://127.0.0.1:${port}` })).toBe(401);
  });

  it('other paths are dropped', async () => {
    expect(typeof (await upgradeStatus(goodHeaders(), '/other'))).toBe('string');
  });

  it('rate-limited IP: a valid cookie still connects; wrong cookies get 429; no cookie gets 401 (F5)', async () => {
    for (let i = 0; i < 10; i++) await fetch(`http://127.0.0.1:${port}/auth?token=bad`);
    expect(await upgradeStatus(goodHeaders())).toBe('open');
    expect(await upgradeStatus({ cookie: 'ct_auth=00', origin: `http://127.0.0.1:${port}` })).toBe(429);
    expect(await upgradeStatus({ origin: `http://127.0.0.1:${port}` })).toBe(401);
  });

  it('wrong cookies count toward the limit; missing cookies do not (F5)', async () => {
    const origin = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 20; i++) expect(await upgradeStatus({ origin })).toBe(401);
    for (let i = 0; i < 10; i++) expect(await upgradeStatus({ cookie: `ct_auth=bad${i}`, origin })).toBe(401);
    expect(await upgradeStatus({ cookie: 'ct_auth=bad', origin })).toBe(429);
  });
});

describe('originAllowed', () => {
  it('normalizes default ports and case', () => {
    expect(originAllowed('https://X.trycloudflare.com', 'x.trycloudflare.com')).toBe(true);
    expect(originAllowed('https://x.trycloudflare.com', 'x.trycloudflare.com:443')).toBe(true);
    expect(originAllowed('http://x.example:8080', 'x.example:8080')).toBe(true);
    expect(originAllowed('http://x.example:8080', 'x.example:8081')).toBe(false);
    expect(originAllowed('http://[::1]:5173', '127.0.0.1:7777')).toBe(false);
    expect(originAllowed('http://localhost.evil.com', 'localhost:7777')).toBe(false);
    expect(originAllowed('file://', '127.0.0.1:7777')).toBe(false);
    expect(originAllowed(undefined, 'x')).toBe(false);
    expect(originAllowed('http://x', undefined)).toBe(false);
  });
});

describe('session', () => {
  it('sends hello with the pane list', async () => {
    const c = await client();
    const hello = await c.next('hello');
    expect(hello).toEqual({ t: 'hello', protocol: 1, serverVersion: '1.2.3', panes: PANES });
  });

  it('subscribe sets interest and sends the initial screen of newly added panes only', async () => {
    const c = await client();
    c.send({ t: 'subscribe', live: ['%0'], preview: [] });
    const s = await c.next('screen', (m) => m.pane === '%0');
    expect(s).toEqual({ t: 'screen', pane: '%0', seq: 7, lines: ['hello from %0'], cursor: { x: 1, y: 2 } });
    const [id] = [...store.interest.keys()];
    expect(store.interest.get(id!)).toEqual({ live: ['%0'], preview: [] });

    c.send({ t: 'subscribe', live: ['%1'], preview: ['%0', '%77'] });
    await c.next('screen', (m) => m.pane === '%1');
    await c.sync();
    expect(c.count((m) => m.t === 'screen' && m.pane === '%0')).toBe(1); // %0 was already subscribed
    expect(store.interest.get(id!)).toEqual({ live: ['%1'], preview: ['%0', '%77'] });
  });

  it('rejects pane ids that are not %<digits> (tmux argv safety, F8)', async () => {
    const c = await client();
    for (const pane of ['%0;', '%0;run-shell', 'nope', '%', '%-1', '%0 ', '%12345678901', '0']) {
      c.send({ t: 'keys', id: `k-${pane}`, pane, keys: ['Enter'] });
      const ack = await c.next('ack', (m) => m.id === `k-${pane}`);
      expect(ack.ok, pane).toBe(false);
    }
    c.send({ t: 'subscribe', live: ['%0;'], preview: [] });
    expect((await c.next('error')).message).toMatch(/pane ids/);
  });

  it('routes store screens only to subscribed clients; panes and events to everyone', async () => {
    const a = await client();
    const b = await client();
    a.send({ t: 'subscribe', live: ['%0'], preview: [] });
    b.send({ t: 'subscribe', live: [], preview: ['%1'] });
    await a.next('screen', (m) => m.pane === '%0');
    await b.next('screen', (m) => m.pane === '%1');

    store.emit('screen', { pane: '%0', seq: 8, lines: ['new'] });
    store.emit('screen', { pane: '%1', seq: 4, lines: ['$ ls'] });
    store.emit('screen', { pane: '%9', seq: 1, lines: ['nobody'] });
    store.emit('panes', PANES.slice(0, 1));
    store.emit('event', { pane: '%0', kind: 'needs_input', at: 42 });
    await a.sync();
    await b.sync();

    expect(a.msgs.filter((m) => m.t === 'screen').map((m) => m.t === 'screen' && m.seq)).toEqual([7, 8]);
    expect(b.msgs.filter((m) => m.t === 'screen').map((m) => m.t === 'screen' && m.seq)).toEqual([3, 4]);
    for (const c of [a, b]) {
      expect(await c.next('panes')).toEqual({ t: 'panes', panes: PANES.slice(0, 1) });
      expect(await c.next('event')).toEqual({ t: 'event', pane: '%0', kind: 'needs_input', at: 42 });
    }
  });

  it('removes interest when a client disconnects', async () => {
    const c = await client();
    c.send({ t: 'subscribe', live: ['%0'], preview: [] });
    await c.next('screen');
    const [id] = [...store.interest.keys()];
    c.ws.close();
    await c.closed;
    await new Promise((r) => setTimeout(r, 20));
    expect(store.removed).toContain(id);
    expect(store.interest.size).toBe(0);
  });

  it('ping → pong', async () => {
    const c = await client();
    c.send({ t: 'ping' });
    expect(await c.next('pong')).toEqual({ t: 'pong' });
  });
});

describe('actions', () => {
  it('input → actions.input + exactly one ack', async () => {
    const c = await client();
    c.send({ t: 'input', id: 'i1', pane: '%0', text: 'hello\nworld', submit: true });
    expect(await c.ack('i1')).toEqual({ t: 'ack', id: 'i1', ok: true });
    await c.sync();
    expect(actions.calls).toEqual([['input', '%0', 'hello\nworld', true]]);
    expect(c.count((m) => m.t === 'ack')).toBe(1);
  });

  it('keys → actions.keys + ack', async () => {
    const c = await client();
    c.send({ t: 'keys', id: 'k1', pane: '%1', keys: ['C-c', 'Enter'] });
    expect(await c.ack('k1')).toEqual({ t: 'ack', id: 'k1', ok: true });
    await c.sync();
    expect(actions.calls).toEqual([['keys', '%1', ['C-c', 'Enter']]]);
    expect(c.count((m) => m.t === 'ack')).toBe(1);
  });

  it('setMode → ack carries ok, mode and error', async () => {
    const c = await client();
    c.send({ t: 'setMode', id: 'm1', pane: '%0', mode: 'plan' });
    expect(await c.ack('m1')).toEqual({ t: 'ack', id: 'm1', ok: true, mode: 'plan' });
    actions.setModeResult = { ok: false, mode: 'acceptEdits' as ClaudeMode, error: 'mode not reachable' };
    c.send({ t: 'setMode', id: 'm2', pane: '%0', mode: 'auto' });
    expect(await c.ack('m2')).toEqual({ t: 'ack', id: 'm2', ok: false, mode: 'acceptEdits', error: 'mode not reachable' });
    await c.sync();
    expect(actions.calls).toEqual([['setMode', '%0', 'plan'], ['setMode', '%0', 'auto']]);
    expect(c.count((m) => m.t === 'ack')).toBe(2);
  });

  it('history → history screen then ack; lines clamped', async () => {
    const c = await client();
    c.send({ t: 'history', id: 'h1', pane: '%0', lines: 999999 });
    await c.ack('h1');
    const iScreen = c.msgs.findIndex((m) => m.t === 'screen' && m.history === true);
    const iAck = c.msgs.findIndex((m) => m.t === 'ack' && m.id === 'h1');
    expect(iScreen).toBeGreaterThanOrEqual(0);
    expect(iScreen).toBeLessThan(iAck);
    expect(c.msgs[iScreen]).toEqual({ t: 'screen', pane: '%0', seq: 7, lines: ['old 1', 'old 2', 'visible'], history: true });

    c.send({ t: 'history', id: 'h2', pane: '%0', lines: 0 });
    c.send({ t: 'history', id: 'h3', pane: '%0', lines: 12.7 });
    await c.ack('h2');
    await c.ack('h3');
    expect(actions.calls).toEqual([['history', '%0', 5000], ['history', '%0', 1], ['history', '%0', 12]]);
  });

  it('action errors → ack ok:false with the message', async () => {
    const c = await client();
    actions.failWith = new Error("can't find pane: %0");
    c.send({ t: 'keys', id: 'k', pane: '%0', keys: ['Enter'] });
    expect(await c.ack('k')).toEqual({ t: 'ack', id: 'k', ok: false, error: "can't find pane: %0" });
    c.send({ t: 'history', id: 'h', pane: '%0', lines: 10 });
    expect(await c.ack('h')).toEqual({ t: 'ack', id: 'h', ok: false, error: "can't find pane: %0" });
    await c.sync();
    expect(c.count((m) => m.t === 'screen')).toBe(0);
    expect(c.count((m) => m.t === 'ack')).toBe(2);
  });

  it('unknown pane → ack ok:false "unknown pane" without calling actions', async () => {
    const c = await client();
    c.send({ t: 'input', id: 'u', pane: '%99', text: 'x', submit: false });
    expect(await c.ack('u')).toEqual({ t: 'ack', id: 'u', ok: false, error: 'unknown pane' });
    expect(actions.calls).toEqual([]);
  });

  it('a client that closes aborts its history, quietly (F13)', async () => {
    let release!: () => void;
    actions.historyGate = new Promise<void>((r) => { release = r; });
    const spies = [vi.spyOn(console, 'error'), vi.spyOn(console, 'warn')];
    for (const s of spies) s.mockImplementation(() => {});
    try {
      const c = await client();
      c.send({ t: 'history', id: 'h', pane: '%0', lines: 100 });
      c.send({ t: 'history', id: 'h2', pane: '%0', lines: 200 });
      await until(() => actions.signals.length === 1);
      const signal = actions.signals[0]!;
      expect(signal.aborted).toBe(false);
      c.ws.close();
      await c.closed;
      await until(() => signal.aborted);
      release(); // its turn comes after the client left: rejected 'cancelled'
      await new Promise((r) => setTimeout(r, 50));
      expect(actions.calls).toHaveLength(1); // the one behind it was never asked for
      for (const s of spies) expect(s).not.toHaveBeenCalled();
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });
});

describe('validation', () => {
  it('invalid JSON and non-objects → error, socket stays open', async () => {
    const c = await client();
    c.send('{not json');
    c.send('[1,2]');
    c.send('null');
    c.send({ t: 'bogus' });
    c.send({ live: [] });
    await c.sync();
    const errors = c.msgs.filter((m) => m.t === 'error');
    expect(errors).toHaveLength(5);
    expect(errors[0]).toEqual({ t: 'error', message: 'invalid JSON' });
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('malformed message with an id → exactly one ack ok:false, no action', async () => {
    const c = await client();
    c.send({ t: 'keys', id: 'bad-key', pane: '%0', keys: ['rm -rf'] });
    c.send({ t: 'keys', id: 'empty', pane: '%0', keys: [] });
    c.send({ t: 'input', id: 'big', pane: '%0', text: 'é'.repeat(33 * 1024), submit: false }); // > 64 KiB in UTF-8
    c.send({ t: 'input', id: 'nosubmit', pane: '%0', text: 'x' });
    c.send({ t: 'setMode', id: 'mode', pane: '%0', mode: 'bypassPermissions' });
    c.send({ t: 'history', id: 'hist', pane: '%0', lines: '10' });
    c.send({ t: 'input', id: 'pane', pane: 3, text: 'x', submit: false });
    for (const id of ['bad-key', 'empty', 'big', 'nosubmit', 'mode', 'hist', 'pane']) {
      const a = await c.ack(id);
      expect(a.ok, id).toBe(false);
      expect(a.error, id).toBeTruthy();
    }
    await c.sync();
    expect(c.count((m) => m.t === 'ack')).toBe(7);
    expect(c.count((m) => m.t === 'error')).toBe(0);
    expect(actions.calls).toEqual([]);
  });

  it('missing/invalid id → error', async () => {
    const c = await client();
    c.send({ t: 'input', pane: '%0', text: 'x', submit: false });
    c.send({ t: 'keys', id: 5, pane: '%0', keys: ['Enter'] });
    await c.sync();
    expect(c.count((m) => m.t === 'error')).toBe(2);
    expect(actions.calls).toEqual([]);
  });

  it('bad subscribe → error', async () => {
    const c = await client();
    c.send({ t: 'subscribe', live: '%0', preview: [] });
    c.send({ t: 'subscribe', live: [1], preview: [] });
    c.send({ t: 'subscribe', live: [] });
    await c.sync();
    expect(c.count((m) => m.t === 'error')).toBe(3);
    expect(store.interest.size).toBe(0);
  });

  it('text at exactly MAX_INPUT_BYTES is accepted', () => {
    const r = parseClientMessage(JSON.stringify({ t: 'input', id: 'a', pane: '%0', text: 'x'.repeat(64 * 1024), submit: false }));
    expect(r.ok).toBe(true);
    const r2 = parseClientMessage(JSON.stringify({ t: 'input', id: 'a', pane: '%0', text: 'x'.repeat(64 * 1024 + 1), submit: false }));
    expect(r2).toMatchObject({ ok: false, id: 'a' });
  });
});

describe('heartbeat', () => {
  it('terminates a client that sends nothing within the idle timeout', async () => {
    await srv.close();
    await startServer({ idleTimeoutMs: 150, sweepIntervalMs: 25 });
    const quiet = await client();
    const chatty = await client();
    const pinger = setInterval(() => chatty.send({ t: 'ping' }), 40);
    try {
      await quiet.closed;
      expect(chatty.ws.readyState).toBe(WebSocket.OPEN);
    } finally {
      clearInterval(pinger);
    }
  });
});

describe('send buffer limit (SECURITY-REVIEW F13)', () => {
  it('drops a client that stops reading instead of buffering replies without bound', async () => {
    await srv.close();
    await startServer({ maxBufferedBytes: 2 * 1024 * 1024 });
    actions.history_ = { lines: Array.from({ length: 2000 }, (_, i) => `${i} ${'x'.repeat(250)}`) }; // ~0.5 MB a reply
    const c = await client();
    await c.next('hello');
    const sock = (c.ws as unknown as { _socket: { pause(): void; resume(): void } })._socket;
    sock.pause();
    for (let i = 0; i < 60; i++) c.send({ t: 'history', id: `h${i}`, pane: '%1', lines: 2000 });
    // The server can't drain to a paused reader; once its buffer passes 2 MiB it terminates the socket.
    await new Promise((r) => setTimeout(r, 1000));
    sock.resume();
    const code = await Promise.race([c.closed, new Promise<string>((r) => setTimeout(() => r('still open'), 3000))]);
    expect(code).toBe(1006);
    expect(c.count((m) => m.t === 'screen' && m.history === true)).toBeLessThan(60);
  });

  it('a client that keeps reading gets every reply', async () => {
    actions.history_ = { lines: Array.from({ length: 2000 }, (_, i) => `${i} ${'x'.repeat(250)}`) };
    const c = await client();
    for (let i = 0; i < 20; i++) c.send({ t: 'history', id: `h${i}`, pane: '%1', lines: 2000 });
    for (let i = 0; i < 20; i++) expect((await c.ack(`h${i}`)).ok).toBe(true);
  });

  it('only the backlog counts toward the limit, not the message going out (SECURITY-REVIEW F20)', async () => {
    await srv.close();
    await startServer({ maxBufferedBytes: 1024 * 1024 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const reader = await client();
      const stalled = await client();
      for (const c of [reader, stalled]) {
        c.send({ t: 'subscribe', live: ['%0'], preview: [] });
        await c.next('screen', (m) => m.pane === '%0');
      }
      const sock = (stalled.ws as unknown as { _socket: { pause(): void; resume(): void } })._socket;
      sock.pause();
      const lines = Array.from({ length: 600 }, (_, i) => denseLine(i)); // ~3.5 MB: over the limit by itself
      store.emit('screen', { pane: '%0', seq: 8, lines });
      expect((await reader.next('screen', (m) => m.seq === 8, 10_000)).lines).toEqual(lines);
      await reader.sync();
      // The stalled client still has the screen queued when the next message goes out.
      store.emit('event', { pane: '%0', kind: 'needs_input', at: 42 });
      await until(() => store.removed.length > 0);
      sock.resume();
      expect(await stalled.closed).toBe(1006);
      await reader.next('event');
      await reader.sync();
      expect(reader.ws.readyState).toBe(WebSocket.OPEN);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('held-back screens (SECURITY-REVIEW F13, F20)', () => {
  /** ~3.5 MB of JSON a screen: two of them put a stalled client over the 4 MiB hold-back line. */
  const big = Array.from({ length: 600 }, (_, i) => denseLine(i));
  const settle = () => new Promise((r) => setTimeout(r, 3 * 200 + 100)); // a few retry periods

  it('a client that fell behind gets the newest screen once it drains, even after the pane goes quiet', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const c = await client();
      c.send({ t: 'subscribe', live: ['%0'], preview: [] });
      await c.next('screen', (m) => m.pane === '%0');
      const sock = stall(c);
      for (let seq = 8; seq <= 13; seq++) emitScreen({ pane: '%0', seq, lines: [`frame ${seq}`, ...big] });
      // Nothing changes from here on, so no new screen will come along to carry seq 13.
      sock.resume();
      const last = await c.next('screen', (m) => m.seq === 13, 15_000);
      expect(last.lines).toEqual(['frame 13', ...big]);
      await settle();
      const seqs = screens(c, '%0').map((m) => m.seq);
      expect(seqs.length).toBeLessThan(7); // some frames were held back, and the newer ones replaced them
      expect(seqs.at(-1)).toBe(13);
      expect(seqs.filter((s) => s === 13)).toHaveLength(1); // sent once, not again on every retry
      await c.sync();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('the initial screens of a big subscribe are paced: the client is not dropped and gets every pane', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ids = Array.from({ length: 32 }, (_, i) => `%${10 + i}`);
      const lines = big.slice(0, 170); // ~1 MB a screen
      for (const [i, id] of ids.entries()) store.screens.set(id, { pane: id, seq: 100 + i, lines: [id, ...lines] });
      const c = await client();
      await c.next('hello');
      c.send({ t: 'subscribe', live: [], preview: ids }); // ~32 MB in all: queued at once, that's over 16 MiB
      for (const [i, id] of ids.entries()) expect((await c.next('screen', (m) => m.pane === id, 15_000)).seq).toBe(100 + i);
      await settle();
      for (const id of ids) expect(screens(c, id), id).toHaveLength(1);
      await c.sync();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('a held pane is forgotten once unsubscribed or gone', async () => {
    store.screens.set('%2', { pane: '%2', seq: 1, lines: ['two'] });
    const c = await client();
    c.send({ t: 'subscribe', live: ['%0'], preview: ['%1', '%2'] });
    for (const p of ['%0', '%1', '%2']) await c.next('screen', (m) => m.pane === p);
    const sock = stall(c);
    for (let seq = 8; seq <= 13; seq++) emitScreen({ pane: '%0', seq, lines: [`frame ${seq}`, ...big] });
    emitScreen({ pane: '%1', seq: 4, lines: ['held 1'] });
    emitScreen({ pane: '%2', seq: 2, lines: ['held 2'] });
    c.send({ t: 'subscribe', live: ['%0'], preview: ['%2'] }); // still sent while reading is paused
    await until(() => [...store.interest.values()].some((i) => i.preview.length === 1));
    store.screens.delete('%2');
    sock.resume();
    await c.next('screen', (m) => m.seq === 13, 15_000);
    await settle();
    expect(screens(c, '%1').map((m) => m.seq)).toEqual([3]);
    expect(screens(c, '%2').map((m) => m.seq)).toEqual([1]);
  });
});

describe('history reply cap (SECURITY-REVIEW F20)', () => {
  const reply = (lines: string[], truncated?: boolean) =>
    JSON.stringify({ t: 'screen', pane: '%0', seq: 7, lines, history: true, ...(truncated ? { truncated } : {}) });

  it('is the whole history screen when it fits', () => {
    const lines = ['old 1', 'old 2', 'visible'];
    expect(historyReplyJson('%0', 7, lines)).toBe(reply(lines));
    expect(historyReplyJson('%0', 7, [])).toBe(reply([]));
  });

  it('keeps the newest lines that fit, counted in UTF-8 bytes', () => {
    const lines = Array.from({ length: 40 }, (_, i) => `${i} é😀▀\x1b[1m"\\`.repeat(1 + (i % 3)));
    const full = reply(lines);
    const fullBytes = Buffer.byteLength(full);
    expect(historyReplyJson('%0', 7, lines, fullBytes)).toBe(full);
    expect(historyReplyJson('%0', 7, lines, fullBytes - 1)).toBe(reply(lines.slice(1), true));
    expect(historyReplyJson('%0', 7, lines, full.length)).not.toBe(full); // UTF-16 length undercounts
    for (let budget = fullBytes; budget >= Buffer.byteLength(reply([], true)); budget -= 7) {
      const json = historyReplyJson('%0', 7, lines, budget);
      const kept = (JSON.parse(json) as { lines: string[] }).lines.length;
      expect(json).toBe(reply(lines.slice(lines.length - kept), kept < lines.length));
      expect(Buffer.byteLength(json)).toBeLessThanOrEqual(budget);
      // As many as fit: one more line wouldn't.
      const more = lines.length - kept - 1;
      if (more >= 0) expect(Buffer.byteLength(reply(lines.slice(more), more > 0))).toBeGreaterThan(budget);
    }
  });

  it('a reply over the cap loses its oldest lines, is still acked ok, and the client stays connected', async () => {
    const lines = Array.from({ length: 5000 }, (_, i) => denseLine(i));
    // Whole, this reply is over the 16 MiB drop limit by itself: before F20 the client was dropped instead.
    expect(Buffer.byteLength(JSON.stringify(lines))).toBeGreaterThan(16 * 1024 * 1024);
    actions.history_ = { lines };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const c = await client();
      c.send({ t: 'history', id: 'big', pane: '%0', lines: 5000 });
      expect(await c.next('ack', (a) => a.id === 'big', 15_000)).toEqual({ t: 'ack', id: 'big', ok: true });
      const i = c.msgs.findIndex((m) => m.t === 'screen' && m.history === true);
      expect(i).toBeGreaterThan(0);
      expect(i).toBeLessThan(c.msgs.findIndex((m) => m.t === 'ack'));
      expect(c.bytes[i]).toBeLessThanOrEqual(MAX_HISTORY_REPLY_BYTES);
      expect(c.bytes[i]).toBeGreaterThan(MAX_HISTORY_REPLY_BYTES - 8 * 1024); // no room for another line
      const s = c.msgs[i] as Extract<ServerMsg, { t: 'screen' }>;
      expect(s.lines.length).toBeGreaterThan(1000);
      expect(s.lines.length).toBeLessThan(5000);
      expect(s).toEqual({ t: 'screen', pane: '%0', seq: 7, lines: lines.slice(-s.lines.length), history: true, truncated: true });
      await c.sync();
      expect(c.ws.readyState).toBe(WebSocket.OPEN);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('history replies one at a time (SECURITY-REVIEW F20)', () => {
  /** ~9 MB of lines: a reply at the 8 MiB cap. */
  const huge = Array.from({ length: 2000 }, (_, i) => `${i} ${'x'.repeat(4500)}`);
  const ask = (c: TestClient, ...ids: string[]) => {
    for (const id of ids) c.send({ t: 'history', id, pane: '%0', lines: 5000 });
  };
  const order = (c: TestClient) => c.msgs.flatMap((m) => (m.t === 'ack' ? [m.id] : m.t === 'screen' && m.history ? ['reply'] : []));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('near-cap replies to a paused reader wait for it, and each ack follows its reply', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      actions.history_ = { lines: huge };
      const c = await client();
      await c.next('hello');
      const sock = stall(c);
      ask(c, 'a', 'b', 'c', 'd', 'e');
      await sleep(700);
      expect(actions.calls).toHaveLength(1); // nothing more is captured while the first reply waits to go out
      sock.resume();
      await c.next('ack', (a) => a.id === 'e', 20_000);
      expect(order(c)).toEqual(['reply', 'a', 'reply', 'b', 'reply', 'c', 'reply', 'd', 'reply', 'e']);
      expect(c.msgs.filter((m) => m.t === 'screen' && m.history).every((m) => m.t === 'screen' && m.truncated)).toBe(true);
      expect(warn).not.toHaveBeenCalled();
      await c.sync();
    } finally {
      warn.mockRestore();
    }
  }, 30_000);

  it('a client that never drains is dropped after the wait, and nothing more is captured', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await srv.close();
      await startServer({ historyDrainMs: 600 });
      actions.history_ = { lines: huge };
      const c = await client();
      await c.next('hello');
      stall(c);
      ask(c, 'a', 'b', 'c');
      await until(() => warn.mock.calls.length > 0);
      expect(warn.mock.calls[0]![0]).toContain('a history reply waited too long');
      await until(() => actions.signals[0]!.aborted); // forgotten
      await sleep(100);
      expect(actions.calls).toHaveLength(1);
      expect(store.removed).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it.each(['closes', 'signs out'])('nothing behind a waiting reply is captured once the client %s', async (how) => {
    actions.history_ = { lines: huge };
    const c = await client();
    await c.next('hello');
    const sock = stall(c);
    ask(c, 'a', 'b');
    await sleep(300);
    if (how === 'closes') c.ws.terminate();
    else await fetch(`http://127.0.0.1:${port}/api/logout`, { method: 'POST', headers: { cookie, origin: `http://127.0.0.1:${port}` } });
    await until(() => actions.signals[0]!.aborted);
    sock.resume();
    await sleep(500);
    expect(actions.calls).toHaveLength(1);
  });

  it('a request that fails does not stop the ones behind it', async () => {
    let release!: () => void;
    actions.historyGate = new Promise<void>((r) => { release = r; });
    const c = await client();
    ask(c, 'a', 'b');
    await until(() => actions.calls.length === 1);
    actions.failWith = new Error('pane went away');
    release();
    expect(await c.ack('a')).toMatchObject({ ok: false, error: 'pane went away' });
    actions.failWith = undefined;
    expect(await c.ack('b')).toBeDefined();
    ask(c, 'c');
    expect(await c.ack('c')).toMatchObject({ ok: true });
  });

  it('refuses more than a queue holds, and takes requests again afterwards', async () => {
    let release!: () => void;
    actions.historyGate = new Promise<void>((r) => { release = r; });
    const c = await client();
    const ids = Array.from({ length: MAX_QUEUE_DEPTH + 1 }, (_, i) => `h${i}`);
    ask(c, ...ids);
    expect(await c.ack(ids.at(-1)!)).toMatchObject({ ok: false, error: 'busy' });
    release();
    await c.ack(ids.at(-2)!);
    ask(c, 'again');
    expect(await c.ack('again')).toMatchObject({ ok: true });
  });

  it('passes on truncated: a reply already cut short, and a capped live screen', async () => {
    actions.history_ = { lines: ['new'], truncated: true };
    const c = await client();
    ask(c, 'a');
    expect(await c.next('screen', (m) => m.history === true)).toMatchObject({ lines: ['new'], truncated: true });
    emitScreen({ pane: '%0', seq: 8, lines: ['tail'], truncated: true });
    c.send({ t: 'subscribe', live: ['%0'], preview: [] });
    expect(await c.next('screen', (m) => m.seq === 8)).toMatchObject({ lines: ['tail'], truncated: true });
  });
});

describe('sessions on the socket (SECURITY-REVIEW F6, PROTOCOL.md P3)', () => {
  it('logout closes that session\'s sockets with 4401 and leaves other sessions open', async () => {
    const other = auth.cookie(false).split(';')[0]!;
    const a1 = await client();
    const a2 = await client();
    const b = await connect({ cookie: other, origin: `http://127.0.0.1:${port}` });
    for (const c of [a1, a2, b]) await c.next('hello');
    const r = await fetch(`http://127.0.0.1:${port}/api/logout`, { method: 'POST', headers: { cookie, origin: `http://127.0.0.1:${port}` } });
    expect(r.status).toBe(204);
    expect(await a1.closed).toBe(4401);
    expect(await a2.closed).toBe(4401);
    await b.sync(); // still open and answering
    expect(await upgradeStatus(goodHeaders())).toBe(401); // the ended session can't reconnect
  });

  it('messages still in flight from a signed-out socket are not acted on', async () => {
    const c = await client();
    await c.next('hello');
    auth.logout(cookie);
    c.send({ t: 'input', id: 'late', pane: '%1', text: 'echo late', submit: true });
    expect(await c.closed).toBe(4401);
    expect(actions.calls.filter((x) => x[0] === 'input')).toHaveLength(0);
  });

  it('an idle-expired session closes its socket with 4401 on the next message', async () => {
    await srv.close();
    let t = Date.now();
    const clockAuth = createAuth({ token: TOKEN, now: () => t, sessionIdleMs: 5 * 60_000 });
    await startServer({}, { auth: clockAuth });
    const c = await client();
    await c.next('hello');
    t += 10 * 60_000; // past the idle limit; the socket's next message notices
    const realNow = Date.now;
    Date.now = () => realNow() + 2 * 60_000; // make the server's touch throttle due
    try {
      c.send({ t: 'ping' });
      expect(await c.closed).toBe(4401);
    } finally {
      Date.now = realNow;
    }
  });

  it('a refused upgrade does not renew the session; an accepted one does (SECURITY-REVIEW F21)', async () => {
    await srv.close();
    let t = Date.now();
    await startServer({}, { auth: createAuth({ token: TOKEN, now: () => t, sessionIdleMs: 10 * 60_000 }) });
    const other = auth.cookie(false).split(';')[0]!;
    const origin = `http://127.0.0.1:${port}`;
    t += 6 * 60_000;
    expect(await upgradeStatus({ cookie, origin: 'https://evil.example' })).toBe(403);
    expect(await upgradeStatus({ cookie: other, origin })).toBe('open');
    t += 5 * 60_000; // 11 minutes since sign-in, 5 since the accepted upgrade
    expect(await upgradeStatus({ cookie, origin })).toBe(401);
    expect(await upgradeStatus({ cookie: other, origin })).toBe('open');
  });
});

describe('a hub that connected here (F60)', () => {
  it('a key that is not a string is refused, not converted', () => {
    const parsed = parseClientMessage('{"t":"keys","id":"1","pane":"%0","keys":[{"toString":1}]}');
    expect(parsed).toMatchObject({ ok: false, error: 'keys: invalid key: object' });
  });

  it('survives a file error of the wrong type, and a handler that throws', async () => {
    const server = http.createServer();
    let remote: RemoteHost | undefined;
    const files = Object.assign(new EventEmitter(), {
      addRemote: (h: RemoteHost) => { remote = h; }, removeRemote() {},
      snapshot: () => ({ t: 'transfers', self: 's', transfers: [], requests: [] }),
    }) as unknown as FilesService;
    const store = new FakeStore();
    store.setInterest = () => { throw new Error('boom'); };
    const a = createAuth({ token: TOKEN });
    const handle = attachWebSocket(server, { store, actions: new FakeActions(), auth: a, serverVersion: 'x', files } as unknown as ServerDeps);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const at = (server.address() as AddressInfo).port;
    const ws = new WebSocket(`ws://127.0.0.1:${at}/ws`, {
      headers: { Cookie: a.cookie(false).split(';')[0]!, Origin: `http://127.0.0.1:${at}` },
    });
    const got: any[] = [];
    ws.on('message', (d) => got.push(JSON.parse(String(d))));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await once(ws, 'open');
      ws.send(JSON.stringify({ t: 'filesOffer', name: 'air' }));
      await vi.waitFor(() => expect(remote).toBeDefined());
      const reply = remote!.call({ op: 'host.space' });
      const call = await vi.waitFor(() => { const m = got.find((x) => x.t === 'filesCall'); expect(m).toBeDefined(); return m!; });
      ws.send(`{"t":"filesResult","id":"${call.id}","ok":false,"code":{"a":1},"error":{"toString":1}}`);
      await expect(reply).rejects.toMatchObject({ code: 'failed', message: 'failed' });
      ws.send(JSON.stringify({ t: 'subscribe', live: ['%0'], preview: [] }));
      ws.send(JSON.stringify({ t: 'ping' }));
      await vi.waitFor(() => expect(got.some((m) => m.t === 'pong')).toBe(true));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('boom'));
    } finally {
      warn.mockRestore();
      ws.terminate();
      handle.close();
      server.close();
    }
  });
});
