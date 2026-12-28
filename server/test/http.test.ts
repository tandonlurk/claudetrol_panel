import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAuth } from '../src/auth';
import { createHostPolicy } from '../src/hosts';
import {
  contentSecurityPolicy, contentType, createServer, isLoopbackAddress, MAX_SOCKET_PATH, requestIsSecure,
  type ClaudetrolServer,
} from '../src/http';
import type {
  Actions, HookEvent, HookParseResult, HookRequest, PaneStore, ScreenSnapshot, ServerDeps,
} from '../src/types';
import type { PaneInfo } from '@claudetrol/shared';

const TOKEN = 'ab'.repeat(32);
const HOOK_SECRET = 'cd'.repeat(32);

class FakeStore extends EventEmitter implements PaneStore {
  hooks: HookEvent[] = [];
  async start() {}
  stop() {}
  getPanes(): PaneInfo[] { return []; }
  getScreen(): ScreenSnapshot | undefined { return undefined; }
  setInterest() {}
  removeClient() {}
  async refresh() { return undefined; }
  applyHook(ev: HookEvent) { this.hooks.push(ev); }
  hasPane() { return false; }
}

const fakeActions: Actions = {
  async input() {},
  async keys() {},
  async setMode() { return { ok: true, mode: 'default' }; },
  async history() { return { lines: [] }; },
};

let tmp: string;
let distDir: string;

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'ct-http-'));
  process.env.CLAUDETROL_CONFIG_DIR = join(tmp, 'config');
  distDir = join(tmp, 'dist');
  mkdirSync(join(distDir, 'assets'), { recursive: true });
  writeFileSync(join(distDir, 'index.html'), '<!doctype html><title>INDEX</title>');
  writeFileSync(join(distDir, 'assets', 'app-abc123.js'), 'console.log("app")');
  writeFileSync(join(distDir, 'style.css'), 'body{}');
  writeFileSync(join(distDir, 'icon.svg'), '<svg/>');
  writeFileSync(join(distDir, '.env'), 'HIDDEN=1');
  writeFileSync(join(tmp, 'secret.txt'), 'TOP-SECRET');
  symlinkSync(join(tmp, 'secret.txt'), join(distDir, 'link.txt'));
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

let srv: ClaudetrolServer;
let base: string;
let port: number;
let store: FakeStore;
let hookCalls: { req: HookRequest; secret: string }[];
let hookResult: HookParseResult;

function makeDeps(overrides: Partial<ServerDeps> = {}): ServerDeps {
  return {
    store,
    actions: fakeActions,
    auth: createAuth({ token: TOKEN }),
    hookSecret: HOOK_SECRET,
    parseHookRequest: (req, secret) => {
      hookCalls.push({ req, secret });
      return hookResult;
    },
    staticDir: distDir,
    serverVersion: '9.9.9',
    ...overrides,
  };
}

beforeEach(async () => {
  store = new FakeStore();
  hookCalls = [];
  hookResult = { ok: true, event: { pane: '%1', event: 'Stop', at: 1 } };
  srv = createServer(makeDeps());
  port = await srv.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  await srv.close();
});

/** Raw request with an unnormalized path (fetch would normalize `..`). */
function raw(path: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: opts.method ?? 'GET', headers: opts.headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d: string) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end(opts.body);
  });
}

/** Request over the hook Unix socket. */
function viaSocket(socketPath: string, path: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request({ socketPath, path, method: opts.method ?? 'POST', headers: opts.headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d: string) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode!, body }));
    });
    req.on('error', reject);
    // The server may answer (413) and close before the upload finishes; that EPIPE is expected.
    req.on('socket', (sock) => sock.on('error', () => {}));
    req.end(opts.body);
  });
}

/** What a signed-in app sends: the cookie and, on a loopback Host, the key from the redirect (F18). */
function signedIn(headers: { 'set-cookie'?: string[] | string | null; location?: string | null }) {
  const set = headers['set-cookie'];
  const cookie = String(Array.isArray(set) ? set[0] : set ?? '').split(';')[0]!;
  const key = /#k=([\w-]+)$/.exec(headers.location ?? '')?.[1];
  return { cookie, ...(key ? { 'x-claudetrol-key': key } : {}) };
}

async function login(): Promise<Record<string, string>> {
  const res = await fetch(`${base}/auth?token=${TOKEN}`, { redirect: 'manual' });
  return signedIn({ 'set-cookie': res.headers.get('set-cookie'), location: res.headers.get('location') });
}

describe('basic routes', () => {
  it('GET /healthz', async () => {
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    expect((await res.text()).trim()).toBe('ok');
  });

  it('listen returns the bound port', () => {
    expect(port).toBeGreaterThan(0);
  });

  it('sets security headers on every response', async () => {
    for (const p of ['/healthz', '/', '/api/session', '/auth?token=x', '/nope', '/api/missing']) {
      const res = await fetch(`${base}${p}`, { redirect: 'manual' });
      expect(res.headers.get('x-content-type-options'), p).toBe('nosniff');
      expect(res.headers.get('referrer-policy'), p).toBe('no-referrer');
      expect(res.headers.get('x-frame-options'), p).toBe('DENY');
    }
  });

  it('Cache-Control: no-store on /auth and /api/*', async () => {
    for (const p of ['/api/session', '/auth?token=x', '/api/missing']) {
      const res = await fetch(`${base}${p}`, { redirect: 'manual' });
      expect(res.headers.get('cache-control'), p).toBe('no-store');
    }
    const res = await fetch(`${base}/auth?token=${TOKEN}`, { redirect: 'manual' });
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('405 for wrong methods', async () => {
    expect((await fetch(`${base}/auth?token=${TOKEN}`, { method: 'PUT' })).status).toBe(405);
    expect((await fetch(`${base}/api/session`, { method: 'POST' })).status).toBe(405);
    expect((await fetch(`${base}/healthz`, { method: 'DELETE' })).status).toBe(405);
    const res = await fetch(`${base}/index.html`, { method: 'PUT', body: 'x' });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('GET, HEAD');
  });

  it('unknown /api route is a JSON 404, not the SPA', async () => {
    const res = await fetch(`${base}/api/nope`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ok: false, error: 'not found' });
  });
});

describe('/auth', () => {
  it('valid token → 303 to / with an HttpOnly cookie', async () => {
    const res = await fetch(`${base}/auth?token=${TOKEN}`, { redirect: 'manual' });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toMatch(/^\/#k=[\w-]{22}$/); // loopback Host (F18)
    const cookie = res.headers.get('set-cookie')!;
    // 127.0.0.1 is a loopback Host: the cookie lasts as long as a loopback session can, 12 hours (F18).
    expect(cookie).toMatch(/^ct_auth=[0-9a-f]{64}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=43200$/);
    expect(cookie).not.toContain('Secure');
    expect(cookie).not.toContain(TOKEN);
  });

  it('a cookie issued on the tunnel host lasts the full 30-day session lifetime (F18)', async () => {
    await srv.close();
    const hosts = createHostPolicy({ bindHost: '127.0.0.1' });
    hosts.addHost('abc-def.trycloudflare.com');
    srv = createServer(makeDeps({ hosts }));
    port = await srv.listen(0, '127.0.0.1');
    const res = await raw(`/auth?token=${TOKEN}`, { headers: { host: 'abc-def.trycloudflare.com', 'x-forwarded-proto': 'https' } });
    expect(res.status).toBe(303);
    expect(res.headers['set-cookie']?.[0]).toMatch(/; Max-Age=2592000; Secure$/);
  });

  it('Secure cookie when the request came over https', async () => {
    const a = await fetch(`${base}/auth?token=${TOKEN}`, { redirect: 'manual', headers: { 'x-forwarded-proto': 'https' } });
    expect(a.headers.get('set-cookie')).toMatch(/; Secure$/);
    const b = await fetch(`${base}/auth?token=${TOKEN}`, { redirect: 'manual', headers: { 'cf-visitor': '{"scheme":"https"}' } });
    expect(b.headers.get('set-cookie')).toMatch(/; Secure$/);
    const c = await fetch(`${base}/auth?token=${TOKEN}`, { redirect: 'manual', headers: { 'x-forwarded-proto': 'http' } });
    expect(c.headers.get('set-cookie')).not.toContain('Secure');
  });

  it('believes x-forwarded-proto and cf-visitor only from a loopback peer, that is cloudflared (F21)', () => {
    const req = (remoteAddress: string | undefined, headers: http.IncomingHttpHeaders) =>
      ({ headers, socket: { remoteAddress } }) as unknown as http.IncomingMessage;
    const https = { 'x-forwarded-proto': 'https' };
    expect(requestIsSecure(req('127.0.0.1', https))).toBe(true);
    expect(requestIsSecure(req('::ffff:127.0.0.1', https))).toBe(true);
    expect(requestIsSecure(req('::1', { 'cf-visitor': '{"scheme":"https"}' }))).toBe(true);
    expect(requestIsSecure(req('127.0.0.1', {}))).toBe(false);
    expect(requestIsSecure(req('192.168.1.20', https))).toBe(false);
    expect(requestIsSecure(req('192.168.1.20', { 'cf-visitor': '{"scheme":"https"}' }))).toBe(false);
    expect(requestIsSecure(req(undefined, https))).toBe(false);
  });

  it('invalid token → 401 HTML', async () => {
    const res = await fetch(`${base}/auth?token=nope`);
    expect(res.status).toBe(401);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(res.headers.get('set-cookie')).toBeNull();
    expect((await fetch(`${base}/auth`)).status).toBe(401);
  });

  it('11th failure in a minute → 429, but the right token still signs in (F5)', async () => {
    for (let i = 0; i < 10; i++) {
      expect((await fetch(`${base}/auth?token=bad${i}`)).status).toBe(401);
    }
    const res = await fetch(`${base}/auth?token=bad`);
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('60');
    expect((await fetch(`${base}/auth?token=${TOKEN}`, { redirect: 'manual' })).status).toBe(303);
    expect((await fetch(`${base}/auth?token=bad`)).status).toBe(429);
  });

  it('a bare /auth, or one with empty values, gets 401 but isn\'t counted as a failure (F21)', async () => {
    for (let i = 0; i < 15; i++) {
      for (const p of ['/auth', '/auth?code=', '/auth?token=', '/auth?other=1']) {
        expect((await fetch(`${base}${p}`)).status, p).toBe(401);
      }
    }
    expect((await fetch(`${base}/auth?token=bad`)).status).toBe(401);
  });

  it('rate limit is keyed by cf-connecting-ip when present', async () => {
    for (let i = 0; i < 10; i++) {
      await fetch(`${base}/auth?token=bad`, { headers: { 'cf-connecting-ip': '203.0.113.1' } });
    }
    expect((await fetch(`${base}/auth?token=bad`, { headers: { 'cf-connecting-ip': '203.0.113.1' } })).status).toBe(429);
    expect((await fetch(`${base}/auth?token=bad`, { headers: { 'cf-connecting-ip': '203.0.113.2' } })).status).toBe(401);
  });
});

describe('/api/session', () => {
  it('200 with SessionInfo when authed', async () => {
    const res = await fetch(`${base}/api/session`, { headers: await login() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, serverVersion: '9.9.9', protocol: 1 });
  });

  it('401 without or with a bad cookie; a bad cookie is cleared, as logout does (F16)', async () => {
    const none = await fetch(`${base}/api/session`);
    expect(none.status).toBe(401);
    expect(none.headers.get('set-cookie')).toBeNull();
    const bad = await fetch(`${base}/api/session`, { headers: { cookie: 'ct_auth=deadbeef' } });
    expect(bad.status).toBe(401);
    expect(await bad.json()).toEqual({ ok: false, error: 'unauthorized' });
    expect(bad.headers.get('set-cookie')).toBe('ct_auth=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    // Over the tunnel the cookie was Secure, and so is the clear.
    const secure = await fetch(`${base}/api/session`, { headers: { cookie: 'ct_auth=deadbeef', 'x-forwarded-proto': 'https' } });
    expect(secure.headers.get('set-cookie')).toBe('ct_auth=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure');
    // A live session's cookie sent to another Host gets nothing there, but it isn't dead: not cleared (F21).
    const other = await raw('/api/session', { headers: { ...(await login()), host: `localhost:${port}` } });
    expect(other.status).toBe(401);
    expect(other.headers['set-cookie']).toBeUndefined();
  });

  it('wrong cookies count as failures; no cookie does not; a valid cookie is never limited (F5)', async () => {
    const signed = await login();
    for (let i = 0; i < 20; i++) expect((await fetch(`${base}/api/session`)).status).toBe(401);
    for (let i = 0; i < 10; i++) {
      expect((await fetch(`${base}/api/session`, { headers: { cookie: `ct_auth=bad${i}` } })).status).toBe(401);
    }
    const limited = await fetch(`${base}/api/session`, { headers: { cookie: 'ct_auth=bad' } });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('set-cookie')).toBe('ct_auth=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0'); // F16
    expect((await fetch(`${base}/api/session`)).status).toBe(401);
    const ok = await fetch(`${base}/api/session`, { headers: signed });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('set-cookie')).toBeNull();
  });
});

describe('/api/hook (Unix socket only, SECURITY-REVIEW F3)', () => {
  const body = JSON.stringify({ hook_event_name: 'Stop', session_id: 's1' });
  let sock: string;

  beforeEach(async () => {
    sock = join(mkdtempSync(join(tmpdir(), 'ct-hs-')), 'hook-default.sock');
    await srv.listenHook(sock);
  });

  it('is not served over TCP at all', async () => {
    for (const method of ['GET', 'POST']) {
      const res = await fetch(`${base}/api/hook`, {
        method, body: method === 'POST' ? body : undefined, headers: { 'x-claudetrol-secret': HOOK_SECRET },
      });
      expect(res.status, method).toBe(404);
    }
    expect(hookCalls).toHaveLength(0);
  });

  it('socket file is mode 0600', () => {
    expect(statSync(sock).isSocket()).toBe(true);
    expect(statSync(sock).mode & 0o777).toBe(0o600);
  });

  it('ok → applyHook + 204, passing headers, body and the hook secret', async () => {
    const res = await viaSocket(sock, '/api/hook', {
      body, headers: { 'content-type': 'application/json', 'x-claudetrol-secret': HOOK_SECRET },
    });
    expect(res.status).toBe(204);
    expect(hookCalls).toHaveLength(1);
    expect(hookCalls[0]!.secret).toBe(HOOK_SECRET);
    expect(hookCalls[0]!.req.body).toBe(body);
    expect(hookCalls[0]!.req.headers['x-claudetrol-secret']).toBe(HOOK_SECRET);
    expect(store.hooks).toEqual([{ pane: '%1', event: 'Stop', at: 1 }]);
  });

  it('delegates error status codes', async () => {
    const headers = { 'x-claudetrol-secret': HOOK_SECRET };
    hookResult = { ok: false, status: 403, error: 'bad secret' };
    let res = await viaSocket(sock, '/api/hook', { body, headers });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ ok: false, error: 'bad secret' });
    hookResult = { ok: false, status: 400, error: 'bad json' };
    res = await viaSocket(sock, '/api/hook', { body, headers });
    expect(res.status).toBe(400);
    expect(store.hooks).toHaveLength(0);
  });

  it('serves nothing else on the socket', async () => {
    expect((await viaSocket(sock, '/api/hook', { method: 'GET' })).status).toBe(405);
    expect((await viaSocket(sock, '/api/session', { method: 'GET' })).status).toBe(404);
    expect((await viaSocket(sock, '/', { method: 'GET' })).status).toBe(404);
    expect((await viaSocket(sock, '/auth?token=' + TOKEN, { method: 'GET' })).status).toBe(404);
    expect(hookCalls).toHaveLength(0);
  });

  it('body over 2MiB → 413', async () => {
    const res = await viaSocket(sock, '/api/hook', {
      body: 'x'.repeat(2 * 1024 * 1024 + 1024), headers: { 'x-claudetrol-secret': HOOK_SECRET },
    });
    expect(res.status).toBe(413);
    expect(hookCalls).toHaveLength(0);
  });
  it('checks the secret before reading the body (F13): wrong or missing secret → 403, body never parsed', async () => {
    const big = 'x'.repeat(2 * 1024 * 1024 + 1024);
    const variants: Record<string, string>[] = [{}, { 'x-claudetrol-secret': 'wrong' }, { 'x-claudetrol-secret': HOOK_SECRET.slice(1) }];
    for (const headers of variants) {
      for (const b of [body, big]) {
        const res = await viaSocket(sock, '/api/hook', { body: b, headers });
        expect(res.status, JSON.stringify(headers)).toBe(403);
        expect(JSON.parse(res.body)).toEqual({ ok: false, error: 'bad hook secret' });
      }
    }
    expect(hookCalls).toHaveLength(0);
    expect(store.hooks).toHaveLength(0);
  });

  it('refuses a socket another live server owns; replaces a stale one; removes its socket on close', async () => {
    const other = createServer(makeDeps());
    await expect(other.listenHook(sock)).rejects.toThrow(/already receiving hooks/);
    await other.close();
    expect(existsSync(sock)).toBe(true); // the failed server didn't delete the live one's socket
    await srv.close();
    expect(existsSync(sock)).toBe(false);
    writeFileSync(sock, 'stale'); // a leftover file in the way
    srv = createServer(makeDeps());
    port = await srv.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${port}`;
    await srv.listenHook(sock);
    expect(statSync(sock).isSocket()).toBe(true);
    expect((await viaSocket(sock, '/api/hook', { body, headers: { 'x-claudetrol-secret': HOOK_SECRET } })).status).toBe(204);
  });

  it('rejects a socket path longer than sun_path allows', async () => {
    const other = createServer(makeDeps());
    await expect(other.listenHook('/tmp/' + 'x'.repeat(MAX_SOCKET_PATH))).rejects.toThrow(/too long/);
    await other.close();
  });

  it('loopback check', () => {
    expect(isLoopbackAddress('127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('127.8.9.10')).toBe(true);
    expect(isLoopbackAddress('::1')).toBe(true);
    expect(isLoopbackAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('192.168.1.5')).toBe(false);
    expect(isLoopbackAddress('::ffff:10.0.0.1')).toBe(false);
    expect(isLoopbackAddress('127.0.0.1.evil')).toBe(false);
    expect(isLoopbackAddress(undefined)).toBe(false);
  });
});

describe('static files', () => {
  it('serves index.html at / with no-cache', async () => {
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(await res.text()).toContain('INDEX');
  });

  it('serves assets with the right content types', async () => {
    const js = await fetch(`${base}/assets/app-abc123.js`);
    expect(js.status).toBe(200);
    expect(js.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(js.headers.get('cache-control')).toContain('immutable');
    expect(await js.text()).toBe('console.log("app")');
    expect((await fetch(`${base}/style.css`)).headers.get('content-type')).toBe('text/css; charset=utf-8');
    expect((await fetch(`${base}/icon.svg`)).headers.get('content-type')).toBe('image/svg+xml');
    expect(contentType('x.woff2')).toBe('font/woff2');
    expect(contentType('x.unknown')).toBe('application/octet-stream');
  });

  it('HEAD returns headers only', async () => {
    const res = await raw('/style.css', { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect(res.headers['content-length']).toBe('6');
    expect(res.body).toBe('');
  });

  it('SPA fallback for unknown paths', async () => {
    for (const p of ['/pane/%253', '/some/deep/route', '/missing.js']) {
      const res = await fetch(`${base}${p}`);
      expect(res.status, p).toBe(200);
      expect(await res.text(), p).toContain('INDEX');
    }
  });

  it('blocks path traversal', async () => {
    const paths = [
      '/../secret.txt',
      '/../../secret.txt',
      '/%2e%2e/secret.txt',
      '/%2E%2E/secret.txt',
      '/..%2fsecret.txt',
      '/%2e%2e%2fsecret.txt',
      '/assets/..%2f..%2fsecret.txt',
      '/..%5csecret.txt',
      '/....//secret.txt',
      `/${'%2e%2e%2f'.repeat(8)}etc/passwd`,
      '/link.txt', // symlink pointing outside dist
      '/.env',
    ];
    for (const p of paths) {
      const res = await raw(p);
      expect(res.body, p).not.toContain('TOP-SECRET');
      expect(res.body, p).not.toContain('HIDDEN');
      expect(res.body, p).not.toMatch(/root:/);
      expect([200, 400, 404], p).toContain(res.status);
    }
    expect((await raw('/..%2fsecret.txt')).status).toBe(404);
    expect((await raw('/%00')).status).toBe(400);
    expect((await raw('/%E0%A4%A')).status).toBe(400);
  });

  it('plain GET /ws without upgrade → 426', async () => {
    expect((await fetch(`${base}/ws`)).status).toBe(426);
  });
});

describe('web app not built', () => {
  it('GET / explains how to build when index.html is missing', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'ct-empty-'));
    const s = createServer(makeDeps({ staticDir: join(empty, 'nope') }));
    const p = await s.listen(0, '127.0.0.1');
    try {
      const res = await fetch(`http://127.0.0.1:${p}/`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/html');
      const text = await res.text();
      expect(text).toContain('npm run build');
      expect(text).toContain('npm run dev:web');
      expect((await fetch(`http://127.0.0.1:${p}/healthz`)).status).toBe(200);
    } finally {
      await s.close();
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe('Host allow-list (SECURITY-REVIEW F10)', () => {
  const paths = ['/', '/healthz', '/index.html', '/auth?token=x', '/api/session'];

  it('answers 421 to a DNS-rebinding Host on every route, before auth or rate limiting', async () => {
    for (const host of ['rebind.attacker.example', `rebind.attacker.example:${port}`, 'localhost.attacker.example', '10.0.0.5', 'localhost@evil.example', 'localhost/x']) {
      for (const p of paths) {
        const res = await raw(p, { headers: { host } });
        expect(res.status, `${host} ${p}`).toBe(421);
        expect(res.headers['set-cookie'], `${host} ${p}`).toBeUndefined();
      }
    }
    // Nothing above counted as an auth failure: a bad token from our own Host still gets 401, not 429.
    expect((await raw('/auth?token=x')).status).toBe(401);
  });

  it('answers 421 to a request with no Host header at all', async () => {
    const reply = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1', () => sock.end('GET /healthz HTTP/1.0\r\n\r\n'));
      let data = '';
      sock.setEncoding('utf8');
      sock.on('data', (d: string) => { data += d; });
      sock.on('end', () => resolve(data));
      sock.on('error', reject);
    });
    expect(reply.split('\r\n')[0]).toMatch(/^HTTP\/1\.[01] 421 /);
  });

  it('accepts loopback names on any port (the Vite proxy keeps Host as localhost:5173)', async () => {
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, 'localhost:5173', `[::1]:${port}`, 'LOCALHOST', '127.0.0.1']) {
      expect((await raw('/healthz', { headers: { host } })).status, host).toBe(200);
    }
  });

  it('accepts exactly the hosts the policy adds (the tunnel host)', async () => {
    await srv.close();
    const hosts = createHostPolicy({ bindHost: '127.0.0.1' });
    srv = createServer(makeDeps({ hosts }));
    port = await srv.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${port}`;
    expect((await raw('/healthz', { headers: { host: 'abc-def.trycloudflare.com' } })).status).toBe(421);
    hosts.addHost('abc-def.trycloudflare.com');
    expect((await raw('/healthz', { headers: { host: 'abc-def.trycloudflare.com' } })).status).toBe(200);
    expect((await raw('/healthz', { headers: { host: 'other.trycloudflare.com' } })).status).toBe(421);
  });
});

describe('Content-Security-Policy (SECURITY-REVIEW F12)', () => {
  it('is sent with the app, the SPA fallback and the HTML error pages', async () => {
    for (const p of ['/', '/index.html', '/some/deep/route', '/auth?token=bad']) {
      const res = await raw(p, { headers: { host: `localhost:${port}` } });
      const csp = res.headers['content-security-policy'];
      expect(csp, p).toBe(contentSecurityPolicy(`localhost:${port}`));
    }
  });

  it('allows only our own scripts and our own socket', () => {
    const csp = contentSecurityPolicy('abc.trycloudflare.com');
    const dir = (name: string) => csp.split('; ').find((d) => d.startsWith(`${name} `));
    expect(dir('default-src')).toBe("default-src 'self'");
    expect(dir('script-src')).toBe("script-src 'self'");
    expect(dir('connect-src')).toBe("connect-src 'self' ws://abc.trycloudflare.com wss://abc.trycloudflare.com");
    expect(dir('object-src')).toBe("object-src 'none'");
    expect(dir('base-uri')).toBe("base-uri 'none'");
    expect(dir('frame-ancestors')).toBe("frame-ancestors 'none'");
    expect(csp).not.toMatch(/unsafe-eval|\*/);
    expect(contentSecurityPolicy(undefined)).toContain("connect-src 'self'; ");
  });
});

describe('login codes, sessions and logout (SECURITY-REVIEW F6/F7, PROTOCOL.md P3)', () => {
  let auth: ReturnType<typeof createAuth>;
  beforeEach(async () => {
    await srv.close();
    auth = createAuth({ token: TOKEN });
    srv = createServer(makeDeps({ auth }));
    port = await srv.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${port}`;
  });
  /** The button's POST (F21). */
  const redeem = (code: string, host = `127.0.0.1:${port}`) =>
    raw('/auth', { method: 'POST', headers: { host, 'x-claudetrol-signin': '1' }, body: code });

  it('/auth?code= signs in once with a fresh session; the code is then used up', async () => {
    const { code } = auth.issueCode();
    const r = await redeem(code);
    expect(r.status).toBe(200);
    const signed = signedIn({ ...r.headers, location: (JSON.parse(r.body) as { location: string }).location });
    expect(signed.cookie).toMatch(/^ct_auth=[0-9a-f]{64}$/);
    expect((await raw('/api/session', { headers: signed })).status).toBe(200);
    const again = await redeem(code);
    expect(again.status).toBe(401);
    expect(again.headers['set-cookie']).toBeUndefined();
    // Fresh links come from SIGUSR1; the server no longer reads its terminal (F19). The page is public: no pid.
    const page = await raw('/auth?token=bad');
    expect(page.body).toContain('run the <code>kill -USR1</code> command shown in the Claudetrol terminal');
    expect(page.body).not.toMatch(/Enter|kill -USR1 \d/);
  });

  it('?token= still works, and every login gets a different session', async () => {
    const a = await login();
    const b = await login();
    expect(a.cookie).not.toBe(b.cookie);
    for (const headers of [a, b]) expect((await raw('/api/session', { headers })).status).toBe(200);
  });

  it('a session only works on the Host it signed in on', async () => {
    const r = await redeem(auth.issueCode().code, `localhost:${port}`);
    const signed = signedIn({ ...r.headers, location: (JSON.parse(r.body) as { location: string }).location });
    expect((await raw('/api/session', { headers: { ...signed, host: `localhost:${port}` } })).status).toBe(200);
    expect((await raw('/api/session', { headers: { ...signed, host: `127.0.0.1:${port}` } })).status).toBe(401);
  });

  it('POST /api/logout (same origin): 204, clears the cookie, ends only that session', async () => {
    const signed = await login();
    const other = await login();
    const r = await raw('/api/logout', { method: 'POST', headers: { ...signed, origin: base } });
    expect(r.status).toBe(204);
    expect(r.headers['set-cookie']).toEqual(['ct_auth=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0']);
    expect(r.headers['cache-control']).toBe('no-store');
    expect((await raw('/api/session', { headers: signed })).status).toBe(401);
    expect((await raw('/api/session', { headers: other })).status).toBe(200);
    // Already signed out, or never signed in: still 204.
    expect((await raw('/api/logout', { method: 'POST', headers: { ...signed, origin: base } })).status).toBe(204);
    expect((await raw('/api/logout', { method: 'POST', headers: { origin: base } })).status).toBe(204);
  });

  it('logout refuses cross-origin and Origin-less requests (403) and other methods (405)', async () => {
    const signed = await login();
    for (const origin of ['https://evil.example', `http://127.0.0.1:${port + 1}`, `http://localhost:${port}`, 'null']) {
      expect((await raw('/api/logout', { method: 'POST', headers: { ...signed, origin } })).status, origin).toBe(403);
    }
    expect((await raw('/api/logout', { method: 'POST', headers: signed })).status).toBe(403);
    expect((await raw('/api/logout', { headers: { ...signed, origin: base } })).status).toBe(405);
    expect((await raw('/api/session', { headers: signed })).status).toBe(200); // none of that signed it out
  });
});
