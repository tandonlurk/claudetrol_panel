// The LocalSend port and discovery against a hostile network (R2: F50-F58, F64; T2-2, T2-4).
import { X509Certificate } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo, Server, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import tls from 'node:tls';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { saveFilesConfig } from '../src/config';
import { createLocalHost, createPromptGate, type LocalHost, type NearbyReceive } from '../src/files/host';
import { createInbox, safeComponent, safeName } from '../src/files/inbox';
import { createDiscovery } from '../src/files/localsend/discovery';
import { loadIdentity, type Identity } from '../src/files/localsend/identity';
import { cleanText, type DeviceInfo } from '../src/files/localsend/protocol';
import { createReceiver, type Receiver, type ReceiverOptions } from '../src/files/localsend/receiver';
import { post, sendFiles } from '../src/files/localsend/sender';
import { createScope } from '../src/files/scope';

// No real multicast: a socket that records what it's told, and a made-up local network.
const udp = vi.hoisted(() => ({
  error: undefined as ((e: Error) => void) | undefined,
  closed: 0,
  noNetwork: false,
  message: undefined as ((buf: Buffer, from: { address: string }) => void) | undefined,
  sendError: undefined as Error | undefined,
}));
vi.mock('node:dgram', () => ({
  createSocket: () => ({
    on(event: string, fn: never) {
      if (event === 'message') udp.message = fn;
      if (event === 'error') udp.error = fn;
    },
    bind(_port: number, done: () => void) { done(); },
    addMembership() {}, unref() {}, setMulticastInterface() {},
    close() { if (udp.closed++) throw new Error('Not running'); },
    send(_m: Buffer, _p: number, _g: string, done: (e?: Error) => void) { done(udp.sendError); },
  }),
}));
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  networkInterfaces: () => {
    if (udp.noNetwork) throw new Error('uv_interface_addresses');
    return { en9: [{ address: '192.168.77.2', family: 'IPv4', internal: false, cidr: '192.168.77.2/24' }] };
  },
}));
vi.mock('../src/files/localsend/sender', async (original) => {
  const real = await original<typeof import('../src/files/localsend/sender')>();
  return { ...real, post: vi.fn(real.post) };
});

const API = '/api/localsend/v2';
let tmp: string;
let me: Identity;
let them: Identity;
const closers: (() => unknown)[] = [];

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => T | undefined | false, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(20);
  }
}
async function identity(dir: string): Promise<Identity> {
  process.env.CLAUDETROL_CONFIG_DIR = join(tmp, dir);
  return loadIdentity();
}

beforeAll(async () => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'ct-recv-')));
  me = await identity('me');
  them = await identity('them');
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
/** Anything here would have ended the server. */
const uncaught: unknown[] = [];
const caught = (e: unknown): void => { uncaught.push(e); };
beforeEach(() => {
  Object.assign(udp, { sendError: undefined, closed: 0, noNetwork: false });
  uncaught.length = 0;
  process.on('uncaughtException', caught).on('unhandledRejection', caught);
});
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
  process.off('uncaughtException', caught).off('unhandledRejection', caught);
  expect(uncaught).toEqual([]);
});

interface Asked { status: number; body: string }
/** One request on its own connection. `send` less than `length` leaves it unfinished. */
function open(port: number, path: string, opts: { id?: Identity; body?: string; length?: number } = {}): { req: http.ClientRequest; reply: Promise<Asked>; closed: Promise<void> } {
  const body = opts.body ?? '';
  const length = opts.length ?? Buffer.byteLength(body);
  const socket = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, ...(opts.id ? { cert: opts.id.cert, key: opts.id.key } : {}) });
  socket.on('error', () => {});
  const closed = new Promise<void>((r) => socket.once('close', () => r()));
  const req = http.request({ createConnection: () => socket, method: 'POST', path: `${API}${path}`, headers: { 'Content-Length': length } });
  const reply = new Promise<Asked>((resolve, reject) => {
    req.on('response', (res) => {
      let s = '';
      res.on('data', (c) => { s += String(c); });
      res.on('end', () => resolve({ status: res.statusCode!, body: s }));
    });
    req.on('error', reject);
  });
  reply.catch(() => {});
  if (Buffer.byteLength(body) === length) req.end(body);
  else { req.flushHeaders(); req.write(body); }
  closers.push(() => socket.destroy());
  return { req, reply, closed };
}
const offerBody = (id: Identity, names: string[], alias = 'Phone', size = 2): string => JSON.stringify({
  info: { alias, fingerprint: id.fingerprint, port: 1, protocol: 'https' },
  files: Object.fromEntries(names.map((fileName, i) => [`f${i}`, { id: `f${i}`, fileName, size, fileType: 'application/octet-stream', metadata: { modified: '2026-01-01T00:00:00.000Z' } }])),
});
const within = <T>(p: Promise<T>, ms: number): Promise<T | 'still open'> => Promise.race([p, sleep(ms).then(() => 'still open' as const)]);

const info = (id: Identity): DeviceInfo => ({ alias: 'me', version: '2.1', fingerprint: id.fingerprint, port: 1, protocol: 'https', download: false });

/** A receiver on its own, taking everything into `landing`. */
async function receiver(extra: Partial<ReceiverOptions> = {}, discardMs = 0): Promise<{ r: Receiver; port: number; state: { began: number; discarded: number } }> {
  const state = { began: 0, discarded: 0 };
  const r = createReceiver({
    identity: me, info: () => info(me), onRegister() {}, onCancel() {},
    decide: async () => ({
      onProgress() {}, onEnd() {},
      landing: {
        async begin() { state.began++; return { file: '', stream: new PassThrough().resume() as never }; },
        async commit() {},
        async discard() { await sleep(discardMs); state.discarded++; },
        saved: () => [],
      },
    }),
    ...extra,
  });
  const port = await r.listen(0, '127.0.0.1');
  closers.push(() => r.close());
  return { r, port, state };
}

/** This Mac, on loopback, with its own inbox and config. */
async function host(opts: { pauseScale?: number } = {}): Promise<{ h: LocalHost; root: string; inbox: string; port: number; got: NearbyReceive[] }> {
  const dir = mkdtempSync(join(tmp, 'host-'));
  const root = join(dir, 'a/b/home');
  mkdirSync(root, { recursive: true });
  process.env.CLAUDETROL_CONFIG_DIR = join(dir, 'config');
  saveFilesConfig({ port: 0, keepFreeBytes: 0, maxInboxBytes: 1e9 });
  const got: NearbyReceive[] = [];
  const inbox = join(root, 'claudetrol-inbox');
  const h = createLocalHost({
    name: 'studio', scope: createScope(root), inboxDir: inbox, discover: false, bindHost: '127.0.0.1',
    freeBytes: async () => 1e12, onChange() {}, onNearby: (r) => got.push(r), log() {}, ...opts,
  });
  await h.start();
  closers.push(() => h.stop());
  return { h, root, inbox, port: h.port(), got };
}
/** Offers one file under `alias`, answering the prompt if there is one, and uploads it. */
async function deliver(m: Awaited<ReturnType<typeof host>>, alias: string, name: string, answer?: 'accept' | 'always'): Promise<void> {
  const asked = open(m.port, '/prepare-upload', { id: them, body: offerBody(them, [name], alias) });
  if (answer) m.h.answer((await until(() => m.h.requests()[0])).id, answer);
  const r = await asked.reply;
  expect(r.status).toBe(200);
  const ok = JSON.parse(r.body) as { sessionId: string; files: { f0: string } };
  expect((await open(m.port, `/upload?sessionId=${ok.sessionId}&fileId=f0&token=${ok.files.f0}`, { id: them, body: 'hi' }).reply).status).toBe(200);
}
const everyFile = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).map((d) => join(d.parentPath, d.name));

/** Something that answers like a LocalSend receiver, however `handle` likes. */
async function fake(handle: (path: string, res: http.ServerResponse) => void): Promise<{ port: number; target: { addresses: string[]; port: number; fingerprint: string } }> {
  const s = https.createServer({ cert: them.cert, key: them.key, requestCert: true, rejectUnauthorized: false }, (req, res) => {
    req.resume();
    req.on('end', () => handle(req.url!.slice(API.length).split('?')[0]!, res));
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  closers.push(() => { s.closeAllConnections(); s.close(); });
  const port = (s.address() as AddressInfo).port;
  const fingerprint = new X509Certificate(them.cert).fingerprint256.replaceAll(':', '');
  return { port, target: { addresses: ['127.0.0.1'], port, fingerprint } };
}

describe('F50: names that look like paths', () => {
  it('makes one safe component of anything', () => {
    for (const raw of ['x/../../y', '../..', '..', '.', '/', '/etc', 'a\\..\\b', '\u061c..', ' .. ']) {
      const n = safeComponent(raw);
      expect(n).not.toContain('/');
      expect(['.', '..', '']).not.toContain(n);
    }
    const dir = join(tmp, 'inbox');
    for (const raw of ['..', 'x/../../y', '.partial']) expect(() => createInbox(dir).landing(raw)).not.toThrow();
  });

  it('keeps a prompted and then a trusted sender inside the inbox', async () => {
    const m = await host();
    await deliver(m, 'x/../../outside-inbox', 'one.txt', 'always');
    await deliver(m, 'x/../../../above-home', 'two.txt'); // trusted now: no tap
    const files = everyFile(join(m.root, '../..'));
    expect(files.filter((f) => f.endsWith('.txt'))).toHaveLength(2);
    for (const f of files.filter((x) => x.endsWith('.txt'))) expect(f.startsWith(`${m.inbox}/`)).toBe(true);
    expect(m.got.map((r) => r.device)).toEqual(['x_.._.._outside-inbox', 'x_.._.._.._above-home']);
  });

  it("keeps another Mac's name inside the inbox too", async () => {
    const m = await host();
    await m.h.call({ op: 'host.receive', from: 'x/../../outside', fingerprint: them.fingerprint, files: [{ name: 'n.txt', size: 2 }] });
    await deliver(m, 'whoever', 'n.txt');
    expect(everyFile(join(m.root, '..')).filter((f) => f.endsWith('n.txt'))).toEqual([join(m.inbox, 'x_.._.._outside/n.txt')]);
  });

  it('shows no path in the prompt', async () => {
    const m = await host();
    open(m.port, '/prepare-upload', { id: them, body: offerBody(them, ['n'], '../../Library\\x') });
    expect((await until(() => m.h.requests()[0])).device).toBe('.._.._Library_x (127.0.0.1)');
  });
});

describe('F51: what a stranger can make the server read', () => {
  it('reads nothing without a certificate, and nothing too big', async () => {
    const { port } = await receiver();
    expect(await within(open(port, '/prepare-upload', { body: '{', length: 100_000 }).reply, 2000)).toMatchObject({ status: 403 });
    expect(await within(open(port, '/prepare-upload', { id: them, body: '{', length: 2_100_000 }).reply, 2000)).toMatchObject({ status: 413 });
  });

  it('will not parse millions of values', async () => {
    const { port } = await receiver();
    const body = `{"info":${JSON.stringify(info(them))},"files":{"a":{"fileName":"a","size":1}},"junk":[${'[],'.repeat(100_000)}[]]}`;
    expect((await open(port, '/prepare-upload', { id: them, body }).reply).status).toBe(413);
  });

  it('reads one large body per address at a time, small ones regardless', async () => {
    const { port } = await receiver();
    open(port, '/prepare-upload', { id: them, body: '{', length: 500_000 });
    await sleep(200);
    expect(await within(open(port, '/prepare-upload', { id: them, body: '{', length: 500_000 }).reply, 2000)).toMatchObject({ status: 429 });
    expect((await open(port, '/prepare-upload', { id: them, body: offerBody(them, ['a']) }).reply).status).toBe(200);
  });

  it('still takes 4000 files with long names', async () => {
    const { port } = await receiver();
    const names = Array.from({ length: 4000 }, (_, i) => `photos, 2026 [trip]/${'n'.repeat(300)}-${i}.jpg`);
    const body = offerBody(them, names);
    expect(body.length).toBeGreaterThan(1_500_000);
    const r = await open(port, '/prepare-upload', { id: them, body }).reply;
    expect(r.status).toBe(200);
    expect(Object.keys((JSON.parse(r.body) as { files: object }).files)).toHaveLength(4000);
  });

  it('caps connections per address', async () => {
    const { port } = await receiver();
    const held = await Promise.all(Array.from({ length: 16 }, () => new Promise<Socket>((resolve) => {
      const s = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false }, () => resolve(s));
    })));
    closers.push(() => held.forEach((s) => s.destroy()));
    await expect(open(port, '/register', { body: '{}' }).reply).rejects.toThrow();
    held[0]!.destroy();
    await sleep(100);
    expect((await open(port, '/register', { body: '{}' }).reply).status).toBe(200);
  });

  it('cleans a huge string without spreading all of it', () => {
    const big = 'ā\n'.repeat(4_000_000);
    const from = performance.now();
    expect(cleanText(big, 64)).toHaveLength(64);
    expect(performance.now() - from).toBeLessThan(200);
  });
});

describe('F52: slow bodies', () => {
  it('ends a request that trickles, but not an accepted upload', async () => {
    const { port } = await receiver({ bodyMs: 300 });
    for (const path of ['/register', '/info', '/prepare-upload', '/upload?sessionId=x']) {
      const slow = open(port, path, { id: them, body: '{', length: 1000 });
      expect(await within(slow.closed, 2000), path).not.toBe('still open');
    }
    const r = await open(port, '/prepare-upload', { id: them, body: offerBody(them, ['a']) }).reply;
    const ok = JSON.parse(r.body) as { sessionId: string; files: { f0: string } };
    const up = open(port, `/upload?sessionId=${ok.sessionId}&fileId=f0&token=${ok.files.f0}`, { id: them, body: 'h', length: 2 });
    await sleep(600);
    up.req.end('i');
    expect((await up.reply).status).toBe(200);
  });
});

describe('F53: prompts', () => {
  it('pauses a device after a no, longer each time, and lets others ask', () => {
    vi.useFakeTimers();
    closers.push(() => vi.useRealTimers());
    const gate = createPromptGate();
    const enter = (cert: string, ip: string): ((end: 'accept' | 'decline' | 'withdrawn') => void) => {
      const leave = gate(cert, ip);
      expect(leave).toBeTypeOf('function');
      return leave as never;
    };
    const stranger = enter('S', '10.0.0.1');
    expect(gate('S', '10.0.0.9')).toBe('busy');
    expect(gate('T', '10.0.0.1')).toBe('busy');
    enter('H', '10.0.0.2')('accept'); // someone else is not blocked
    const b = enter('B', '10.0.0.3');
    const c = enter('C', '10.0.0.4');
    expect(gate('D', '10.0.0.5')).toBe('busy'); // three at most
    b('accept');
    c('accept');
    stranger('decline');
    expect(gate('S', '10.0.0.9')).toBe('wait');
    expect(gate('new cert', '10.0.0.1')).toBe('wait');
    vi.advanceTimersByTime(31_000);
    enter('S', '10.0.0.1')('decline');
    vi.advanceTimersByTime(31_000);
    expect(gate('S', '10.0.0.1')).toBe('wait');
    vi.advanceTimersByTime(30_000);
    enter('S', '10.0.0.1')('accept');
  });

  it('forgives one withdrawal, and counts the ones after it (F68)', () => {
    vi.useFakeTimers();
    closers.push(() => vi.useRealTimers());
    const gate = createPromptGate();
    const giveUp = (): void => {
      const leave = gate('S', '10.0.0.1');
      expect(leave).toBeTypeOf('function');
      vi.advanceTimersByTime(59_000);
      (leave as (end: 'withdrawn') => void)('withdrawn');
    };
    const pause = (ms: number): void => {
      vi.advanceTimersByTime(ms - 1000);
      expect(gate('S', '10.0.0.1')).toBe('wait');
      vi.advanceTimersByTime(2000);
    };
    for (const ms of [5000, 30_000, 60_000, 120_000]) { giveUp(); pause(ms); }
  });

  it('refuses a new prompt right after a decline, then asks again', async () => {
    const m = await host({ pauseScale: 0.01 });
    const ask = (): Promise<Asked> => open(m.port, '/prepare-upload', { id: them, body: offerBody(them, ['n']) }).reply;
    const first = ask();
    m.h.answer((await until(() => m.h.requests()[0])).id, 'decline');
    expect((await first).status).toBe(403);
    expect((await within(ask(), 1000) as Asked).status).toBe(429);
    await sleep(400);
    void ask();
    await until(() => m.h.requests()[0]);
  });

  it('does not ask about what cannot fit', async () => {
    const m = await host();
    saveFilesConfig({ maxInboxBytes: 1 });
    expect(await within(open(m.port, '/prepare-upload', { id: them, body: offerBody(them, ['n']) }).reply, 2000)).toMatchObject({ status: 507 });
    expect(m.h.requests()).toEqual([]);
    expect(m.got[0]!.ended!.error).toMatch(/Not enough room/);
  });
});

describe('F54 and F58: discovery', () => {
  const device = (n: number, name = `d${n}`): DeviceInfo => ({ alias: name, version: '2.1', fingerprint: `FP${n}`, port: 1, protocol: 'https', download: false });
  const discovery = (log: (m: string) => void = () => {}): ReturnType<typeof createDiscovery> => createDiscovery({ identity: me, info: () => info(me), log });

  it('gives one address two places, drops stale entries and never shuts a newcomer out', () => {
    vi.useFakeTimers();
    closers.push(() => vi.useRealTimers());
    const d = discovery();
    for (let i = 0; i < 70; i++) d.seen(device(i, 'iPhone'), '10.0.0.66');
    expect(d.devices()).toHaveLength(2);
    for (let i = 100; i < 170; i++) { vi.advanceTimersByTime(10); d.seen(device(i), `10.0.1.${i}`); }
    d.seen(device(999, 'real'), '10.0.0.2');
    expect(d.devices().map((x) => x.name)).toContain('real');
    expect(d.devices()).toHaveLength(64);
    vi.advanceTimersByTime(91_000);
    d.seen(device(1000), '10.0.0.3');
    expect(d.devices()).toHaveLength(1);
  });

  it('tells two devices of one name apart by address', () => {
    const d = discovery();
    d.seen(device(1, 'iPhone'), '10.0.0.1');
    d.seen(device(2, 'iPhone'), '10.0.0.2');
    d.seen(device(3, 'iPad'), '10.0.0.3');
    expect(d.devices().map((x) => x.name)).toEqual(['iPad', 'iPhone (10.0.0.1)', 'iPhone (10.0.0.2)']);
  });

  it('does not connect to a source outside the local networks', async () => {
    vi.mocked(post).mockClear();
    vi.mocked(post).mockRejectedValue(new Error('not really'));
    closers.push(() => vi.mocked(post).mockReset());
    const d = discovery();
    await d.start();
    const hello = Buffer.from(JSON.stringify(device(1)));
    for (const address of ['8.8.8.8', '192.168.78.5', '127.0.0.1']) udp.message!(hello, { address });
    expect(post).not.toHaveBeenCalled();
    udp.message!(hello, { address: '192.168.77.9' });
    expect(post).toHaveBeenCalledOnce();
    d.stop();
  });

  it('gives a small request a total deadline', async () => {
    const slow = await fake((_path, res) => {
      res.writeHead(200);
      const drip = setInterval(() => res.write(' '), 50);
      res.on('close', () => clearInterval(drip));
    });
    const real = await vi.importActual<typeof import('../src/files/localsend/sender')>('../src/files/localsend/sender');
    await expect(within(real.post(me, slow.target, '/register', '{}', 400), 3000)).rejects.toThrow();
  });

  it('says once why it cannot announce (T2-4)', async () => {
    vi.useFakeTimers();
    closers.push(() => vi.useRealTimers());
    const logged: string[] = [];
    const d = discovery((m) => logged.push(m));
    await d.start();
    udp.sendError = new Error('send EHOSTUNREACH');
    d.announce();
    vi.advanceTimersByTime(4000);
    d.announce();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatch(/EHOSTUNREACH.*Local Network/);
    d.stop();
  });
});

describe('T2-2: stopping', () => {
  it('waits for a running upload to discard its partial file', async () => {
    const { r, port, state } = await receiver({}, 200);
    const ans = await open(port, '/prepare-upload', { id: them, body: offerBody(them, ['a'], 'P', 100) }).reply;
    const ok = JSON.parse(ans.body) as { sessionId: string; files: { f0: string } };
    open(port, `/upload?sessionId=${ok.sessionId}&fileId=f0&token=${ok.files.f0}`, { id: them, body: 'half', length: 100 });
    await until(() => state.began === 1);
    await r.close();
    expect(state.discarded).toBe(1);
  });
});

describe("F55 and F57: other people's text", () => {
  it('cleans the names in the transfer list', async () => {
    const m = await host();
    saveFilesConfig({ trusted: [{ fingerprint: them.fingerprint, name: 'P' }] });
    const name = `a\u202eb\nc\u061cd${'x'.repeat(3000)}`;
    await open(m.port, '/prepare-upload', { id: them, body: offerBody(them, [name]) }).reply;
    expect(m.got[0]!.names[0]).toMatch(/^a b c dx+$/);
    expect(m.got[0]!.names[0]!.length).toBe(200);
    expect(safeComponent('a\u061cb')).toBe('ab');
  });

  it('shortens very long names quickly, keeping the extension', () => {
    const long = `${'😀'.repeat(2000)}.jpeg`;
    const from = performance.now();
    for (let i = 0; i < 100; i++) safeName(long);
    expect(performance.now() - from).toBeLessThan(500);
    expect(safeComponent(long)).toBe(`${'😀'.repeat(48)}.jpeg`);
    expect(Buffer.byteLength(safeComponent(`a${'é'.repeat(300)}`))).toBeLessThanOrEqual(200);
  });
});

describe('sending', () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmp, 'send-')));
    writeFileSync(join(root, 'a'), 'aa');
    writeFileSync(join(root, 'b'), 'bb');
  });
  const files = [{ name: 'a', path: 'a', size: 2 }, { name: 'b', path: 'b', size: 2 }];
  const send = (target: { addresses: string[]; port: number; fingerprint: string }): Promise<unknown> => sendFiles({
    identity: me, info: info(me), target, scope: createScope(root), files, signal: new AbortController().signal, acceptMs: 3000,
    onProgress() {}, onAccepted() {},
  });
  /** Takes the files listed in `take`. */
  const taker = (take: string[]) => fake((path, res) => {
    if (path === '/prepare-upload') res.end(JSON.stringify({ sessionId: 's', files: Object.fromEntries(take.map((f) => [f, 't'])) }));
    else res.end();
  });

  it("cleans the receiver's reason", async () => {
    const f = await fake((_p, res) => res.writeHead(403).end(JSON.stringify({ message: 'no\u202e\nway\u061c!' })));
    await expect(send(f.target)).rejects.toMatchObject({ message: 'no  way !' });
  });

  it('fails when nothing was taken (F56)', async () => {
    const none = await fake((_p, res) => res.writeHead(204).end());
    await expect(send(none.target)).rejects.toThrow('took none of the files');
    await expect(send((await taker([])).target)).rejects.toThrow('took none of the files');
  });

  it('notes on the job when only some were taken (F56)', async () => {
    const some = await taker(['f1']);
    const m = await host();
    writeFileSync(join(m.root, 'a'), 'aa');
    writeFileSync(join(m.root, 'b'), 'bb');
    const { job } = await m.h.call({ op: 'host.push', files, ticket: { id: 't', ...some.target } });
    await sleep(500);
    expect(await m.h.call({ op: 'host.job', job })).toMatchObject({ state: 'done', error: 'it took only 1 of 2 files' });
  });

  it('runs only so many sends at once (F64)', async () => {
    const silent = await fake(() => {});
    const m = await host();
    writeFileSync(join(m.root, 'a'), 'aa');
    const push = (): Promise<unknown> => m.h.call({ op: 'host.push', files: [files[0]!], ticket: { id: 't', ...silent.target } });
    for (let i = 0; i < 16; i++) await push();
    await expect((async () => push())()).rejects.toThrow('too many transfers');
  });
});


/** A POST with no length announced, so the body goes in chunks. `end: false` leaves it unfinished. */
function chunked(port: number, path: string, body: string, opts: { id?: Identity; end?: boolean } = {}): { req: http.ClientRequest; status: Promise<number | string> } {
  const socket = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, ...(opts.id ? { cert: opts.id.cert, key: opts.id.key } : {}) });
  socket.on('error', () => {});
  const req = http.request({ createConnection: () => socket, method: 'POST', path: `${API}${path}` });
  const status = new Promise<number | string>((resolve) => {
    req.on('response', (res) => { res.resume(); resolve(res.statusCode!); });
    req.on('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? e.message));
  });
  req.write(body);
  if (opts.end !== false) req.end();
  closers.push(() => socket.destroy());
  return { req, status };
}
const alive = async (port: number): Promise<number> => (await open(port, '/register', { body: '{}' }).reply).status;

describe('F67: the deadline after the request is gone', () => {
  const big = 'x'.repeat(3_000_000);
  it.each([
    ['/register, no certificate, 200 kB', '/register', 'x'.repeat(200_000), false],
    ['/register, no certificate, 3 MB', '/register', big, false],
    ['413 half way through an offer', '/prepare-upload', big, true],
  ])('%s', async (_name, path, body, cert) => {
    const { port } = await receiver({ bodyMs: 100 });
    chunked(port, path, body, cert ? { id: them } : {});
    await sleep(400);
    expect(await alive(port)).toBe(200);
  });

  it('a refusal before the body is read, and a client that leaves half way', async () => {
    const { port } = await receiver({ bodyMs: 100 });
    expect((await open(port, '/prepare-upload', { body: '{', length: 100_000 }).reply).status).toBe(403);
    for (const path of ['/register', '/prepare-upload', '/info']) {
      const c = chunked(port, path, '{', { id: them, end: false });
      await sleep(30);
      c.req.destroy();
    }
    await sleep(400);
    expect(await alive(port)).toBe(200);
  });

  it('a second request on a connection that is kept alive', async () => {
    const { port } = await receiver({ bodyMs: 150 });
    const agent = new https.Agent({ keepAlive: true, maxSockets: 1, rejectUnauthorized: false });
    closers.push(() => agent.destroy());
    const ports = new Set<number>();
    const get = (): Promise<number> => new Promise((resolve, reject) => {
      const req = https.request({ host: '127.0.0.1', port, agent, method: 'POST', path: `${API}/register` }, (res) => {
        ports.add(res.socket.localPort!);
        res.resume();
        res.on('end', () => resolve(res.statusCode!));
      });
      req.on('error', reject);
      req.end('{}');
    });
    for (let i = 0; i < 15; i++) expect(await get()).toBe(200); // no listeners may pile up on the socket
    await sleep(400);
    expect(await get()).toBe(200);
    expect(ports.size).toBe(1); // and the old deadlines did not cut it
  });

  it('half a request line', async () => {
    const { port } = await receiver({ bodyMs: 300 });
    const s = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false }, () => s.write('POST /api'));
    s.on('error', () => {});
    s.resume();
    closers.push(() => s.destroy());
    expect(await within(new Promise((r) => s.once('close', r)), 2000)).not.toBe('still open');
  });
});

describe('nothing from the network ends the process', () => {
  it('a server error after listening', async () => {
    const made = vi.spyOn(https, 'createServer');
    closers.push(() => made.mockRestore());
    const { port } = await receiver();
    const server = made.mock.results[0]!.value as https.Server;
    expect(() => server.emit('error', new Error('accept EMFILE'))).not.toThrow();
    expect(await alive(port)).toBe(200);
  });

  it('a callback that throws when a session ends, or as data arrives', async () => {
    const { r, port } = await receiver({
      decide: async () => ({
        onProgress() { throw new Error('progress'); },
        onEnd() { throw new Error('end'); },
        landing: { async begin() { return { file: '', stream: new PassThrough().resume() as never }; }, async commit() {}, async discard() {}, saved: () => [] },
      }),
      idleMs: 200,
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    closers.push(() => logged.mockRestore());
    const session = async (): Promise<string> => {
      const a = await open(port, '/prepare-upload', { id: them, body: offerBody(them, ['a']) }).reply;
      const ok = JSON.parse(a.body) as { sessionId: string; files: { f0: string } };
      return `/upload?sessionId=${ok.sessionId}&fileId=f0&token=${ok.files.f0}`;
    };
    expect((await open(port, await session(), { id: them, body: 'hi' }).reply).status).toBeGreaterThanOrEqual(400);
    await session();
    await sleep(500); // the idle timer ends it
    await session();
    await r.close();
    expect(logged).toHaveBeenCalled();
  });

  it("an app callback that throws when a prompt's sender leaves", async () => {
    const dir = mkdtempSync(join(tmp, 'throws-'));
    process.env.CLAUDETROL_CONFIG_DIR = join(dir, 'config');
    saveFilesConfig({ port: 0, keepFreeBytes: 0, maxInboxBytes: 1e9 });
    const h = createLocalHost({
      name: 'studio', scope: createScope(dir), inboxDir: join(dir, 'inbox'), discover: false, bindHost: '127.0.0.1',
      freeBytes: async () => 1e12, onChange() { throw new Error('boom'); }, onNearby() {}, log() {},
    });
    await h.start();
    closers.push(() => h.stop());
    const asked = open(h.port(), '/prepare-upload', { id: them, body: offerBody(them, ['n']) });
    await until(() => h.requests().length === 1);
    asked.req.destroy();
    await until(() => h.requests().length === 0);
  });

  it('a second UDP error, or no network when a packet arrives', async () => {
    const d = createDiscovery({ identity: me, info: () => info(me), log() {} });
    await d.start();
    udp.noNetwork = true;
    expect(() => udp.message!(Buffer.from(JSON.stringify({ alias: 'p', fingerprint: 'F', port: 1, protocol: 'https' })), { address: '192.168.77.9' })).not.toThrow();
    udp.noNetwork = false;
    udp.error!(new Error('one'));
    expect(() => udp.error!(new Error('two'))).not.toThrow();
  });
});

describe('F69: strangers holding the large-body slots', () => {
  const names = Array.from({ length: 700 }, (_, i) => `file-${i}`);
  const large = (id: Identity): string => offerBody(id, names);

  it('are no bother to a trusted device, or to one with a ticket', async () => {
    const m = await host();
    open(m.port, '/prepare-upload', { id: me, body: '{', length: 500_000 });
    await sleep(200);
    const ask = async (): Promise<number> => (await open(m.port, '/prepare-upload', { id: them, body: large(them) }).reply).status;
    expect(await ask()).toBe(429);
    await m.h.call({ op: 'host.receive', from: 'air', fingerprint: them.fingerprint, files: names.map((name) => ({ name, size: 2 })) });
    expect(await ask()).toBe(200);
    saveFilesConfig({ trusted: [{ fingerprint: them.fingerprint, name: 'P' }] });
    expect(await ask()).toBe(200);
  });

  it('need more than two addresses', async () => {
    const made = vi.spyOn(https, 'createServer');
    closers.push(() => made.mockRestore());
    const { port } = await receiver();
    let n = 0;
    (made.mock.results[0]!.value as https.Server).prependListener('secureConnection', (s) => {
      Object.defineProperty(s, 'remoteAddress', { configurable: true, value: `10.0.0.${++n}` });
    });
    for (let i = 0; i < 2; i++) open(port, '/prepare-upload', { id: me, body: '{', length: 500_000 });
    await sleep(300);
    expect((await open(port, '/prepare-upload', { id: them, body: large(them) }).reply).status).toBe(200);
  });
});

describe('F70: every request ends, whatever the receiver does', () => {
  type Answer = (s: tls.TLSSocket) => void;
  const head = (status: string, more = ''): string => `HTTP/1.1 ${status}\r\n${more}\r\n`;
  const json = (body: string): string => head('200 OK', `Content-Length: ${Buffer.byteLength(body)}\r\n`) + body;
  const accept: Answer = (s) => s.write(json('{"sessionId":"s","files":{"f0":"t"}}'));
  const drip = (s: tls.TLSSocket, what: string): void => {
    const t = setInterval(() => s.write(what), 40);
    s.on('close', () => clearInterval(t));
  };
  const hostile: [string, Answer][] = [
    ['101', (s) => s.write(head('101 Switching Protocols', 'Upgrade: x\r\nConnection: Upgrade\r\n'))],
    ['103 without end', (s) => drip(s, head('103 Early Hints'))],
    ['100 without end', (s) => drip(s, head('100 Continue'))],
    ['headers without end', (s) => { s.write('HTTP/1.1 200 OK\r\n'); drip(s, 'x: y\r\n'); }],
    ['a body without end', (s) => { s.write(head('200 OK', 'Transfer-Encoding: chunked\r\n')); drip(s, '1\r\n \r\n'); }],
    ['a body cut off', (s) => { s.end(head('200 OK', 'Content-Length: 50\r\n') + '{'); }],
    ['a refusal whose body never ends', (s) => { s.write(head('403 No', 'Transfer-Encoding: chunked\r\n')); drip(s, '1\r\n \r\n'); }],
  ];

  /** Answers each request as soon as its head is in, and reads no further. */
  async function raw(on: (path: string) => Answer): Promise<{ addresses: string[]; port: number; fingerprint: string }> {
    const open = new Set<tls.TLSSocket>();
    const server = tls.createServer({ cert: them.cert, key: them.key }, (s) => {
      open.add(s);
      s.on('error', () => {});
      s.once('data', (d) => {
        s.pause();
        on(String(d).split(' ')[1]!.slice(API.length).split('?')[0]!)(s);
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    closers.push(() => { for (const s of open) s.destroy(); server.close(); });
    const fingerprint = new X509Certificate(them.cert).fingerprint256.replaceAll(':', '');
    return { addresses: ['127.0.0.1'], port: (server.address() as AddressInfo).port, fingerprint };
  }

  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmp, 'f70-')));
    writeFileSync(join(root, 'a'), '');
    truncateSync(join(root, 'a'), 30_000_000); // more than the sockets will buffer
  });
  const send = (target: Awaited<ReturnType<typeof raw>>, more: { signal?: AbortSignal; acceptMs?: number; idleMs?: number } = {}): Promise<string> =>
    sendFiles({
      identity: me, info: info(me), target, scope: createScope(root), files: [{ name: 'a', path: 'a', size: 30_000_000 }],
      signal: new AbortController().signal, acceptMs: 300, idleMs: 300, onProgress() {}, onAccepted() {}, ...more,
    }).then(() => 'sent', () => 'failed');

  it.each(hostile)('%s, to the offer', async (_name, answer) => {
    expect(await within(send(await raw(() => answer)), 7000)).toBe('failed');
  });

  it.each(hostile)('%s, to the upload', async (_name, answer) => {
    const target = await raw((path) => (path === '/prepare-upload' ? accept : path === '/upload' ? answer : () => {}));
    expect(await within(send(target), 7000)).toBe('failed');
  });

  it.each(hostile)('%s, and Cancel ends it at once', async (_name, answer) => {
    for (const stage of ['/prepare-upload', '/upload']) {
      // Its answer to /cancel never comes either.
      const target = await raw((path) => (path === stage ? answer : path === '/prepare-upload' ? accept : () => {}));
      const stop = new AbortController();
      const done = send(target, { signal: stop.signal, acceptMs: 60_000, idleMs: 60_000 });
      await sleep(300);
      stop.abort();
      expect(await within(done, 1000), stage).toBe('failed');
    }
  });

  it.each(hostile)('%s, to a small request', async (_name, answer) => {
    const real = await vi.importActual<typeof import('../src/files/localsend/sender')>('../src/files/localsend/sender');
    const done = real.post(me, await raw(() => answer), '/register', '{}', 500).then(() => 'answered', () => 'failed');
    expect(await within(done, 3000)).toBe('failed');
  });

  it('frees the job slots', async () => {
    const target = await raw(() => hostile[0]![1]);
    const m = await host();
    writeFileSync(join(m.root, 'a'), 'aa');
    const push = (): Promise<{ job: string }> => m.h.call({ op: 'host.push', files: [{ name: 'a', path: 'a', size: 2 }], ticket: { id: 't', ...target } });
    const jobs: string[] = [];
    for (let i = 0; i < 16; i++) jobs.push((await push()).job);
    await sleep(1500);
    for (const job of jobs) expect((await m.h.call({ op: 'host.job', job })).state).toBe('failed');
    await push();
  });

  it('still waits for a slow, honest receiver', async () => {
    writeFileSync(join(root, 'b'), 'hi');
    const { port, target } = await fake((path, res) => {
      setTimeout(() => res.end(path === '/prepare-upload' ? '{"sessionId":"s","files":{"f0":"t"}}' : ''), path === '/prepare-upload' ? 2500 : 500);
    });
    expect(port).toBe(target.port);
    await expect(sendFiles({
      identity: me, info: info(me), target, scope: createScope(root), files: [{ name: 'b', path: 'b', size: 2 }],
      signal: new AbortController().signal, acceptMs: 4000, idleMs: 2000, onProgress() {}, onAccepted() {},
    })).resolves.toBe(1);
  });
});
