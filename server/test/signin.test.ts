// Sign-in hardening: the second secret on loopback Hosts (F18), the button page, cookies from other ports and
// the Origin's scheme (F21).
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { ServerMsg } from '@claudetrol/shared';
import { createAuth } from '../src/auth';
import { createHostPolicy } from '../src/hosts';
import { createServer, type ClaudetrolServer } from '../src/http';
import { createPeerLink } from '../src/peers';
import type { Actions, PaneStore } from '../src/types';
import { originAllowed } from '../src/ws';

const TOKEN = 'ab'.repeat(32);
const PHONE = 'abc-def.trycloudflare.com';
const MIN = 60_000;

let tmp: string;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'ct-signin-'));
  process.env.CLAUDETROL_CONFIG_DIR = tmp;
  writeFileSync(join(tmp, 'a.png'), 'png');
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

let srv: ClaudetrolServer;
let port: number;
let auth: ReturnType<typeof createAuth>;
let time = 0;
const sockets: WebSocket[] = [];

beforeEach(async () => {
  time = 1_000_000;
  auth = createAuth({ token: TOKEN, now: () => time });
  const store = Object.assign(new EventEmitter(), {
    getPanes: () => [], getScreen: () => undefined, setInterest() {}, removeClient() {}, hasPane: () => false,
  }) as unknown as PaneStore;
  const hosts = createHostPolicy({ bindHost: '127.0.0.1' });
  hosts.addHost(PHONE);
  srv = createServer({
    store, auth, hosts, actions: {} as Actions, hookSecret: 'x', serverVersion: '1',
    parseHookRequest: () => ({ ok: false, status: 400, error: 'no' }), staticDir: join(tmp, 'dist'), memesDir: tmp,
  });
  port = await srv.listen(0, '127.0.0.1');
});
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  await srv.close();
});

type Reply = { status: number; headers: http.IncomingHttpHeaders; body: string };
function raw(path: string, headers: Record<string, string> = {}, method = 'GET', body?: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (d: string) => { data += d; });
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

const redeem = (code: string, headers: Record<string, string> = {}) =>
  raw('/auth', { 'x-claudetrol-signin': '1', ...headers }, 'POST', code);

const here = () => `127.0.0.1:${port}`;

/** Signs in with the token on `host`: the cookie pair and, if one was given, the key. */
async function signIn(host = here()) {
  const r = await raw(`/auth?token=${TOKEN}`, { host });
  const cookie = r.headers['set-cookie']![0]!.split(';')[0]!;
  const key = /^\/#k=([\w-]+)$/.exec(r.headers.location!)?.[1];
  return { cookie, key, location: r.headers.location };
}

/** The upgrade's HTTP status, and the subprotocol the server selected. */
function upgrade(headers: Record<string, string>, protocols: string[] = []): Promise<{ status: number; protocol: string; error?: string; hello?: ServerMsg }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, protocols, { headers });
    sockets.push(ws);
    let protocol = '';
    ws.on('upgrade', (res) => { protocol = String(res.headers['sec-websocket-protocol'] ?? ''); });
    ws.on('message', (d) => resolve({ status: 101, protocol, hello: JSON.parse(String(d)) as ServerMsg }));
    ws.on('unexpected-response', (_q, res) => { res.resume(); resolve({ status: res.statusCode!, protocol }); });
    ws.on('error', (err) => resolve({ status: 101, protocol, error: err.message }));
  });
}
const protocolsFor = (key: string) => ['claudetrol', `claudetrol.key.${key}`];

describe('the key of a loopback sign-in (F18)', () => {
  it('is in the redirect fragment only, at least 128 bits, new each time', async () => {
    const a = await signIn();
    const b = await signIn(`localhost:${port}`);
    expect(Buffer.from(a.key!, 'base64url').length).toBeGreaterThanOrEqual(16);
    expect(a.key).not.toBe(b.key);
    for (const host of [PHONE, '127.0.0.1.trycloudflare.invalid']) expect(auth.login(false, host).key, host).toBeUndefined();
  });

  it('the harvested cookie with the right Host and Origin opens no socket', async () => {
    const { cookie, key } = await signIn();
    const headers = { Cookie: cookie, Origin: `http://${here()}` };
    expect((await upgrade(headers)).status).toBe(401);
    expect((await upgrade(headers, protocolsFor('A'.repeat(22)))).status).toBe(401);
    const ok = await upgrade(headers, protocolsFor(key!));
    expect(ok.hello?.t).toBe('hello');
    expect(ok.protocol).toBe('claudetrol');
  });

  it('a live cookie without its key is not counted on /ws', async () => {
    const { cookie, key } = await signIn();
    const Origin = `http://${here()}`;
    for (let i = 0; i < 12; i++) expect((await upgrade({ Cookie: cookie, Origin })).status).toBe(401);
    expect((await upgrade({ Cookie: 'ct_auth=junk', Origin })).status).toBe(401); // 429 if they had counted
    expect((await upgrade({ Cookie: cookie, Origin }, protocolsFor(key!))).status).toBe(101);
  });

  it('reads no key from a protocol header over 256 characters', async () => {
    const { cookie, key } = await signIn();
    const headers = { Cookie: cookie, Origin: `http://${here()}` };
    const offer = protocolsFor(key!);
    const pad = (length: number) => [...offer, 'x'.repeat(length - offer.join(',').length - 1)]; // ws joins with ','
    expect((await upgrade(headers, pad(256))).status).toBe(101);
    expect((await upgrade(headers, pad(257))).status).toBe(401);
  });

  it('never echoes the key, whatever order the protocols come in', async () => {
    const { cookie, key } = await signIn();
    const headers = { Cookie: cookie, Origin: `http://${here()}` };
    const [fixed, secret] = protocolsFor(key!) as [string, string];
    expect((await upgrade(headers, [secret, fixed])).protocol).toBe('claudetrol');
    const bare = await upgrade(headers, [secret]);
    expect(bare.protocol).toBe('');
    expect(bare.error).toMatch(/no subprotocol/i);
  });

  it('is needed on /api/session, which otherwise leaves the session and the cookie alone', async () => {
    const { cookie, key } = await signIn();
    const wrong: Record<string, string>[] = [{ cookie }, { cookie, 'x-claudetrol-key': 'A'.repeat(22) }, { cookie, 'x-claudetrol-key': 'A'.repeat(5000) }];
    for (const headers of wrong) {
      for (let i = 0; i < 12; i++) {
        const r = await raw('/api/session', headers);
        expect(r.status).toBe(401); // never 429: not counted
        expect(r.headers['set-cookie']).toBeUndefined();
      }
    }
    expect((await raw('/api/session', { cookie, 'x-claudetrol-key': key! })).status).toBe(200);
    expect((await raw('/api/session', { cookie: 'ct_auth=junk' })).status).toBe(401); // and nothing had counted
  });

  it('is needed to sign out', async () => {
    const { cookie, key } = await signIn();
    const origin = `http://${here()}`;
    const r = await raw('/api/logout', { cookie, origin }, 'POST');
    expect(r.status).toBe(409); // still live, so not to be reported as signed out (F101)
    expect(r.headers['set-cookie']).toBeUndefined();
    const signed: Record<string, string> = { cookie, 'x-claudetrol-key': key! };
    expect((await raw('/api/session', signed)).status).toBe(200);
    expect((await raw('/api/logout', { ...signed, origin }, 'POST')).status).toBe(204);
    expect((await raw('/api/session', signed)).status).toBe(401);
  });

  it('isn\'t needed for memes, but without it nothing renews the session', async () => {
    const { cookie, key } = await signIn();
    const signed: Record<string, string> = { cookie, 'x-claudetrol-key': key! };
    for (let i = 0; i < 2; i++) {
      time += 25 * MIN;
      expect((await raw('/api/memes', { cookie })).status).toBe(200);
      expect((await raw('/api/memes/a.png', { cookie })).status).toBe(200);
      expect((await raw('/api/session', { cookie })).status).toBe(401);
      expect((await upgrade({ Cookie: cookie, Origin: `http://${here()}` })).status).toBe(401);
    }
    time += 11 * MIN; // 61 minutes since the only use with the key
    expect((await raw('/api/session', signed)).status).toBe(401);
  });

  it('a hub on a loopback URL reads it from the redirect and sends it', async () => {
    const link = createPeerLink({
      config: () => ({ name: 'air', url: `http://127.0.0.1:${port}`, token: TOKEN }), log: () => {}, retryMs: () => 60_000,
    });
    try {
      link.start();
      await vi.waitFor(() => expect(link.status()).toEqual({ status: 'online' }));
    } finally {
      link.stop();
    }
  });
});

describe('through the tunnel (no key, as before)', () => {
  const phone = { host: PHONE, 'x-forwarded-proto': 'https' };

  it('signs in with the button and connects with no subprotocol', async () => {
    const page = await raw(`/auth?code=x`, phone);
    expect(page.status).toBe(200);
    const r = await redeem(auth.issueCode().code, { ...phone, origin: `https://${PHONE}` });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ ok: true, location: '/' });
    expect(r.headers['set-cookie']![0]).toMatch(/; Max-Age=2592000; Secure$/);
    const cookie = r.headers['set-cookie']![0]!.split(';')[0]!;
    expect((await raw('/api/session', { ...phone, cookie })).status).toBe(200);
    const ok = await upgrade({ ...phone, Cookie: cookie, Origin: `https://${PHONE}` });
    expect(ok.hello?.t).toBe('hello');
    expect(ok.protocol).toBe('');
    // cloudflared's other way of saying https.
    expect((await upgrade({ host: PHONE, 'cf-visitor': '{"scheme":"https"}', Cookie: cookie, Origin: `https://${PHONE}` })).status).toBe(101);
    // A plain-http page for the same host, injected on the phone's network (F21).
    expect((await upgrade({ ...phone, Cookie: cookie, Origin: `http://${PHONE}` })).status).toBe(403);
    expect((await raw('/api/logout', { ...phone, cookie, origin: `http://${PHONE}` }, 'POST')).status).toBe(403);
    expect((await raw('/api/logout', { ...phone, cookie, origin: `https://${PHONE}` }, 'POST')).status).toBe(204);
  });

  it('an https Origin without the forwarding headers still works, except on loopback', async () => {
    const { cookie } = await signIn(PHONE);
    expect((await upgrade({ host: PHONE, Cookie: cookie, Origin: `https://${PHONE}` })).status).toBe(101);
    expect(originAllowed(`https://${PHONE}`, PHONE, false)).toBe(true);
    expect(originAllowed(`http://${PHONE}`, PHONE, true)).toBe(false);
    for (const host of ['127.0.0.1:7777', 'localhost:5173', '[::1]:7777']) {
      expect(originAllowed(`https://${host}`, host, false), host).toBe(false);
      expect(originAllowed(`https://${host}`, host, true), host).toBe(true);
      expect(originAllowed(`http://${host}`, host, false), host).toBe(true);
    }
  });
});

describe('the sign-in page (F21)', () => {
  it('opening a code link redeems nothing and says nothing about the code', async () => {
    const { code } = auth.issueCode();
    const good = await raw(`/auth?code=${code}`);
    const bad = await raw('/auth?code=nope');
    expect((await raw(`/auth?code=${code}`, {}, 'HEAD')).status).toBe(405);
    expect(good.status).toBe(200);
    expect(good.body).toBe(bad.body);
    expect(good.body).not.toContain(code);
    expect(good.body).toContain('Sign in</button>');
    expect(good.body).toContain('<script src="/auth/signin.js">');
    expect(good.body).not.toMatch(/<script>|<form|onclick/);
    expect(good.headers['set-cookie']).toBeUndefined();
    expect(good.headers['cache-control']).toBe('no-store');
    expect(good.headers['content-security-policy']).toContain("script-src 'self';");
    expect((await redeem(code)).status).toBe(200);
    expect((await redeem(code)).status).toBe(401);
  });

  it('serves its script as a file', async () => {
    const r = await raw('/auth/signin.js');
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(() => new Function(r.body)).not.toThrow();
  });

  it('its button says what went wrong, and follows a good answer into the app', async () => {
    const script = (await raw('/auth/signin.js')).body;
    const run = async (answer: () => Promise<Response>) => {
      let tap = async () => {};
      const button = { hidden: false, disabled: true, textContent: 'Sign in', addEventListener: (_t: string, f: () => Promise<void>) => { tap = f; } };
      const msg = { textContent: '' };
      const app = { hidden: true };
      const went: string[] = [];
      const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => answer());
      const byId: Record<string, unknown> = { go: button, msg, app };
      new Function('document', 'location', 'fetch', script)(
        { getElementById: (id: string) => byId[id] }, { search: '?code=abc', replace: (to: string) => went.push(to) }, fetchMock);
      expect(button.disabled).toBe(false);
      await tap();
      expect(fetchMock.mock.calls[0]).toMatchObject(['/auth', { method: 'POST', body: 'abc', headers: { 'x-claudetrol-signin': '1' } }]);
      return { button, msg: msg.textContent, app, went };
    };
    const status = (s: number, body = '{}') => async () => new Response(body, { status: s });
    expect((await run(status(200, '{"location":"/#k=xyz"}'))).went).toEqual(['/#k=xyz']);
    const used = await run(status(401));
    expect(used.msg).toMatch(/already used or expired/);
    expect([used.button.hidden, used.app.hidden]).toEqual([true, false]);
    for (const [answer, text] of [
      [status(429), /Too many attempts/], [status(502), /HTTP 502/],
      [async () => { throw new TypeError('network'); }, /Couldn't reach Claudetrol/],
    ] as const) {
      const r = await run(answer);
      expect(r.msg).toMatch(text);
      expect([r.button.hidden, r.button.disabled, r.button.textContent]).toEqual([false, false, 'Sign in']);
    }
  });

  it('its button can\'t be tapped twice, and it waits a minute before giving up', async () => {
    const script = (await raw('/auth/signin.js')).body;
    let tap = async () => {};
    const button = { disabled: true, hidden: false, textContent: '', addEventListener: (_t: string, f: () => Promise<void>) => { tap = f; } };
    const msg = { textContent: '' };
    vi.useFakeTimers();
    try {
      new Function('document', 'location', 'fetch', script)(
        { getElementById: (id: string) => (id === 'go' ? button : msg) }, { search: '?code=abc' },
        (_u: string, init: RequestInit) => new Promise((_res, rej) => init.signal!.addEventListener('abort', () => rej(new Error('aborted')))));
      const done = tap();
      expect(button.disabled).toBe(true);
      await vi.advanceTimersByTimeAsync(59_000);
      expect(button.disabled).toBe(true);
      await vi.advanceTimersByTimeAsync(1_000);
      await done;
      expect(button.disabled).toBe(false);
      expect(msg.textContent).toMatch(/Couldn't reach/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cuts off a body that goes on after its 413, having answered it (F104)', async () => {
    const reply = await new Promise<{ status: number; closed: boolean }>((resolve) => {
      let status = 0;
      const sock = net.connect(port, '127.0.0.1', () => {
        sock.write(`POST /auth HTTP/1.1\r\nHost: ${here()}\r\nx-claudetrol-signin: 1\r\nTransfer-Encoding: chunked\r\n\r\n`);
      });
      const chunk = `200\r\n${'a'.repeat(512)}\r\n`;
      const feed = setInterval(() => sock.write(chunk), 50);
      const done = (closed: boolean) => { clearInterval(feed); clearTimeout(limit); sock.destroy(); resolve({ status, closed }); };
      const limit = setTimeout(() => done(false), 4000);
      sock.on('data', (d) => { status ||= Number(/^HTTP\/1\.1 (\d+)/.exec(String(d))?.[1]); });
      sock.on('error', () => {});
      sock.on('close', () => done(true));
    });
    expect(reply).toEqual({ status: 413, closed: true });
  });

  it('counts wrong codes, lets a right one through anyway, and refuses other callers', async () => {
    const { code } = auth.issueCode();
    expect((await raw('/auth', {}, 'POST', code)).status).toBe(403); // not the page
    expect((await redeem('x'.repeat(300))).status).toBe(413);
    for (let i = 0; i < 12; i++) expect((await redeem('')).status).toBe(401); // guesses nothing
    for (let i = 0; i < 10; i++) expect((await redeem(`bad${i}`)).status).toBe(401);
    const limited = await redeem('bad');
    expect(limited.status).toBe(429);
    expect(limited.headers['retry-after']).toBe('60');
    expect((await redeem(code)).status).toBe(200);
  });
});

describe('a cookie from another port (F21)', () => {
  it('is neither counted nor cleared while its session lives', async () => {
    const dev = await signIn('localhost:5173');
    const other = { host: `localhost:${port}`, cookie: dev.cookie };
    for (let i = 0; i < 12; i++) {
      const r = await raw('/api/session', other);
      expect(r.status).toBe(401);
      expect(r.headers['set-cookie']).toBeUndefined();
    }
    expect((await upgrade({ host: other.host, Cookie: dev.cookie, Origin: `http://${other.host}` })).status).toBe(401);
    const out = await raw('/api/logout', { ...other, origin: `http://${other.host}` }, 'POST');
    expect(out.status).toBe(409);
    expect(out.headers['set-cookie']).toBeUndefined();
    expect((await raw('/api/session', { host: 'localhost:5173', cookie: dev.cookie, 'x-claudetrol-key': dev.key! })).status).toBe(200);
    expect((await raw('/api/session', { cookie: 'ct_auth=junk' })).status).toBe(401); // nothing had counted
  });
});
