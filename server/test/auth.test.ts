import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createAuth, ipKey, safeEqual } from '../src/auth';

const TOKEN = 'a'.repeat(64);

beforeAll(() => {
  process.env.CLAUDETROL_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'ct-auth-'));
});

afterEach(() => {
  vi.useRealTimers();
});

/** A sign-in on `host`: its cookie pair and, on a loopback Host, the key (F18). */
function signIn(auth: ReturnType<typeof createAuth>, host: string) {
  const { cookie, key } = auth.login(false, host);
  return { pair: cookiePair(cookie), key };
}

function cookiePair(setCookie: string): string {
  return setCookie.split(';')[0]!;
}

describe('createAuth', () => {
  it('checks the token', () => {
    const auth = createAuth({ token: TOKEN });
    expect(auth.checkToken(TOKEN)).toBe(true);
    expect(auth.checkToken('b'.repeat(64))).toBe(false);
    expect(auth.checkToken('')).toBe(false);
    expect(auth.checkToken(TOKEN.slice(1))).toBe(false);
    expect(auth.checkToken(TOKEN + 'a')).toBe(false);
  });

  it('round-trips the session cookie without exposing the token', () => {
    const auth = createAuth({ token: TOKEN });
    const set = auth.cookie(false);
    expect(set).toMatch(/^ct_auth=[0-9a-f]{64}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000$/);
    expect(set).not.toContain(TOKEN);
    const pair = cookiePair(set);
    expect(auth.isAuthed(pair)).toBe(true);
    expect(auth.isAuthed(`theme=dark; ${pair}; other=1`)).toBe(true);
    expect(auth.cookie(true)).toMatch(/^ct_auth=[0-9a-f]{64}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure$/);
  });

  it('rejects wrong, missing and malformed cookies', () => {
    const auth = createAuth({ token: TOKEN });
    const other = createAuth({ token: 'c'.repeat(64) });
    expect(auth.isAuthed(undefined)).toBe(false);
    expect(auth.isAuthed('')).toBe(false);
    expect(auth.isAuthed(cookiePair(other.cookie(false)))).toBe(false);
    expect(auth.isAuthed(`ct_auth=${TOKEN}`)).toBe(false); // the raw token is not a session
    expect(auth.isAuthed('ct_auth=')).toBe(false);
    expect(auth.isAuthed('ct_auth')).toBe(false);
    expect(auth.isAuthed('xct_auth=' + cookiePair(auth.cookie(false)).slice(8))).toBe(false);
  });

  it('compares in constant time across different lengths without throwing', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abcd')).toBe(false);
    expect(safeEqual('', 'x'.repeat(1000))).toBe(false);
    const auth = createAuth({ token: TOKEN });
    expect(() => auth.isAuthed('ct_auth=short')).not.toThrow();
    expect(auth.isAuthed('ct_auth=short')).toBe(false);
    expect(auth.isAuthed(`ct_auth=${'f'.repeat(5000)}`)).toBe(false);
  });

  it('rate limits failures per IP within the window', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const auth = createAuth({ token: TOKEN });
    for (let i = 0; i < 9; i++) auth.recordFailure('1.2.3.4');
    expect(auth.isRateLimited('1.2.3.4')).toBe(false);
    auth.recordFailure('1.2.3.4');
    expect(auth.isRateLimited('1.2.3.4')).toBe(true);
    expect(auth.isRateLimited('5.6.7.8')).toBe(false);

    vi.setSystemTime(1_000_000 + 59_999);
    expect(auth.isRateLimited('1.2.3.4')).toBe(true);
    vi.setSystemTime(1_000_000 + 60_000);
    expect(auth.isRateLimited('1.2.3.4')).toBe(false);
  });

  it('uses a sliding window and custom limits', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const auth = createAuth({ token: TOKEN, maxFailures: 3, windowMs: 1000 });
    auth.recordFailure('ip');
    vi.setSystemTime(500);
    auth.recordFailure('ip');
    auth.recordFailure('ip');
    expect(auth.isRateLimited('ip')).toBe(true);
    vi.setSystemTime(1000); // first failure expires
    expect(auth.isRateLimited('ip')).toBe(false);
    auth.recordFailure('ip');
    expect(auth.isRateLimited('ip')).toBe(true);
  });

  it('derives the client IP from cf-connecting-ip, else the socket', () => {
    const auth = createAuth({ token: TOKEN });
    expect(auth.clientIp({ 'cf-connecting-ip': '203.0.113.9' }, '127.0.0.1')).toBe('203.0.113.9');
    expect(auth.clientIp({ 'cf-connecting-ip': ['198.51.100.1', 'x'] }, '127.0.0.1')).toBe('198.51.100.1');
    expect(auth.clientIp({}, '127.0.0.1')).toBe('127.0.0.1');
    expect(auth.clientIp({}, '::ffff:10.0.0.2')).toBe('10.0.0.2');
    expect(auth.clientIp({ 'cf-connecting-ip': '' }, '::1')).toBe('0:0:0:0::/64');
    expect(auth.clientIp({}, undefined)).toBe('unknown');
  });

  it('trusts cf-connecting-ip only from a loopback peer (cloudflared), F4', () => {
    const auth = createAuth({ token: TOKEN });
    expect(auth.clientIp({ 'cf-connecting-ip': '203.0.113.9' }, '::ffff:127.0.0.1')).toBe('203.0.113.9');
    expect(auth.clientIp({ 'cf-connecting-ip': '203.0.113.9' }, '192.168.1.5')).toBe('192.168.1.5');
    expect(auth.clientIp({ 'cf-connecting-ip': '203.0.113.9' }, '::ffff:192.168.1.5')).toBe('192.168.1.5');
  });

  it('keys IPv6 by /64 and caps junk keys, F4', () => {
    expect(ipKey('2001:db8:abcd:12:1::5')).toBe('2001:db8:abcd:12::/64');
    expect(ipKey('2001:0db8:abcd:0012:ffff:ffff:ffff:ffff')).toBe('2001:db8:abcd:12::/64');
    expect(ipKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(ipKey('fe80::1%en0')).toBe('fe80:0:0:0::/64');
    expect(ipKey('::ffff:198.51.100.7')).toBe('198.51.100.7');
    expect(ipKey('198.51.100.7')).toBe('198.51.100.7');
    expect(ipKey('x'.repeat(5000))).toHaveLength(45);
    expect(ipKey('1:2:3')).toBe('1:2:3'); // unparseable: used as is (capped)
    expect(ipKey('')).toBe('unknown');
    const auth = createAuth({ token: TOKEN, maxFailures: 2 });
    auth.recordFailure(auth.clientIp({ 'cf-connecting-ip': '2001:db8:1:2::a' }, '127.0.0.1'));
    auth.recordFailure(auth.clientIp({ 'cf-connecting-ip': '2001:db8:1:2::b' }, '127.0.0.1'));
    expect(auth.isRateLimited(auth.clientIp({ 'cf-connecting-ip': '2001:db8:1:2:ffff::c' }, '127.0.0.1'))).toBe(true);
    expect(auth.isRateLimited(auth.clientIp({ 'cf-connecting-ip': '2001:db8:1:3::a' }, '127.0.0.1'))).toBe(false);
  });

  it('bounds the limiter table: past 10k keys new ones share a bucket, until the sweep frees room, F4', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const auth = createAuth({ token: TOKEN, maxFailures: 3, windowMs: 1000 });
    for (let i = 0; i < 10_000; i++) auth.recordFailure(`k${i}`);
    auth.recordFailure('late-1');
    auth.recordFailure('late-2');
    expect(auth.isRateLimited('late-3')).toBe(false);
    auth.recordFailure('late-3');
    expect(auth.isRateLimited('late-4')).toBe(true); // shared overflow bucket
    expect(auth.isRateLimited('k1')).toBe(false); // existing keys keep their own bucket
    vi.advanceTimersByTime(1000); // window passes; the sweep empties the table
    auth.recordFailure('late-5');
    expect(auth.isRateLimited('late-6')).toBe(false);
  });

  it('keeps at most maxFailures timestamps per key', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const auth = createAuth({ token: TOKEN, maxFailures: 3, windowMs: 1000 });
    for (let i = 0; i < 1000; i++) auth.recordFailure('ip');
    expect(auth.isRateLimited('ip')).toBe(true);
    vi.setSystemTime(1000);
    expect(auth.isRateLimited('ip')).toBe(false);
  });

  it('hashes at most 4 ct_auth values per header, and only ones of the right length, F4', () => {
    const auth = createAuth({ token: TOKEN });
    const good = cookiePair(auth.cookie(false));
    expect(auth.isAuthed(`ct_auth=1; ct_auth=2; ct_auth=3; ${good}`)).toBe(true);
    expect(auth.isAuthed(`ct_auth=1; ct_auth=2; ct_auth=3; ct_auth=4; ${good}`)).toBe(false);
    expect(auth.isAuthed(Array(1600).fill('ct_auth=x').join('; '))).toBe(false);
  });

  it('hasCookie tells "no cookie" from "wrong cookie"', () => {
    const auth = createAuth({ token: TOKEN });
    expect(auth.hasCookie(undefined)).toBe(false);
    expect(auth.hasCookie('theme=dark')).toBe(false);
    expect(auth.hasCookie('ct_auth=')).toBe(true);
    expect(auth.hasCookie('theme=dark; ct_auth=00')).toBe(true);
  });
});

describe('sessions (SECURITY-REVIEW F6, PROTOCOL.md P3)', () => {
  const MIN = 60_000;
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;
  function clock(start = 1_000_000) {
    let t = start;
    return { now: () => t, advance: (ms: number) => { t += ms; } };
  }

  it('every login gets its own random session, and none is derived from the token', () => {
    const auth = createAuth({ token: TOKEN });
    const a = cookiePair(auth.cookie(false));
    const b = cookiePair(auth.cookie(false));
    expect(a).not.toBe(b);
    expect(auth.isAuthed(a)).toBe(true);
    expect(auth.isAuthed(b)).toBe(true);
    // The same token in another process (a restart) knows none of these sessions.
    expect(createAuth({ token: TOKEN }).isAuthed(a)).toBe(false);
  });

  it('sessionOf gives an opaque id, never the cookie value', () => {
    const auth = createAuth({ token: TOKEN });
    const pair = cookiePair(auth.cookie(false));
    const id = auth.sessionOf(pair)!;
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(pair).not.toContain(id);
    expect(auth.sessionOf('ct_auth=' + 'f'.repeat(64))).toBeUndefined();
  });

  it('a session issued on one Host does not work on another', () => {
    const auth = createAuth({ token: TOKEN });
    const pair = cookiePair(auth.cookie(true, 'Abc.trycloudflare.com'));
    expect(auth.isAuthed(pair, 'abc.trycloudflare.com')).toBe(true);
    expect(auth.isAuthed(pair, '127.0.0.1:7777')).toBe(false);
    expect(auth.isAuthed(pair, 'other.trycloudflare.com')).toBe(false);
    expect(auth.isAuthed(pair, 'abc.trycloudflare.com')).toBe(true); // still alive after the misses
  });

  it('a request without a Host does not match a Host-bound session (F21)', () => {
    const auth = createAuth({ token: TOKEN });
    const pair = cookiePair(auth.cookie(true, 'abc.trycloudflare.com'));
    expect(auth.isAuthed(pair)).toBe(false);
    expect(auth.isAuthed(pair, '')).toBe(false);
    expect(auth.logout(pair)).toBeUndefined();
    expect(auth.isAuthed(pair, 'abc.trycloudflare.com')).toBe(true);
  });

  it('logout ends exactly that session and notifies listeners', () => {
    const auth = createAuth({ token: TOKEN });
    const { pair: a, key: ka } = signIn(auth, 'localhost:7777');
    const { pair: b, key: kb } = signIn(auth, 'localhost:7777');
    const ended: string[] = [];
    const off = auth.onSessionEnd((id) => ended.push(id));
    const idA = auth.sessionOf(a, 'localhost:7777', ka);
    expect(auth.logout(a, 'evil.example', ka)).toBeUndefined(); // wrong host: nothing ends
    expect(auth.logout(a, 'localhost:7777', kb)).toBeUndefined(); // wrong key: nothing ends
    expect(auth.logout(a, 'localhost:7777', ka)).toBe(idA);
    expect(ended).toEqual([idA]);
    expect(auth.isAuthed(a, 'localhost:7777', ka)).toBe(false);
    expect(auth.isAuthed(b, 'localhost:7777', kb)).toBe(true);
    expect(auth.logout(a, 'localhost:7777', ka)).toBeUndefined();
    off();
    auth.logout(b, 'localhost:7777', kb);
    expect(ended).toHaveLength(1);
  });

  it('ends a session after the idle time; any use resets the clock', () => {
    const c = clock();
    const auth = createAuth({ token: TOKEN, now: c.now, sessionIdleMs: 1000 });
    const ended: string[] = [];
    auth.onSessionEnd((id) => ended.push(id));
    const pair = cookiePair(auth.cookie(false));
    const id = auth.sessionOf(pair)!;
    c.advance(900);
    expect(auth.isAuthed(pair)).toBe(true); // used: idle clock restarts
    c.advance(900);
    expect(auth.touchSession(id)).toBe(true);
    c.advance(1000);
    expect(auth.touchSession(id)).toBe(false);
    expect(auth.isAuthed(pair)).toBe(false);
    expect(ended).toEqual([id]);
  });

  it('keeps a bounded number of sessions, dropping the least recently used', () => {
    const auth = createAuth({ token: TOKEN });
    const first = cookiePair(auth.cookie(false));
    const second = cookiePair(auth.cookie(false));
    for (let i = 0; i < 998; i++) auth.cookie(false);
    expect(auth.isAuthed(first)).toBe(true); // touching it makes `second` the oldest
    auth.cookie(false);
    expect(auth.isAuthed(second)).toBe(false);
    expect(auth.isAuthed(first)).toBe(true);
  });

  it('clearCookie deletes the cookie', () => {
    const auth = createAuth({ token: TOKEN });
    expect(auth.clearCookie(false)).toBe('ct_auth=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    expect(auth.clearCookie(true)).toBe('ct_auth=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure');
  });

  it('every session ends 30 days after sign-in, however often it is used; the cookie lasts as long (F21)', () => {
    const c = clock();
    const auth = createAuth({ token: TOKEN, now: c.now });
    const ended: string[] = [];
    auth.onSessionEnd((id) => ended.push(id));
    const host = 'abc.trycloudflare.com';
    const set = auth.cookie(true, host);
    expect(set).toMatch(/; Max-Age=2592000; Secure$/);
    const pair = cookiePair(set);
    const id = auth.sessionOf(pair, host)!;
    for (let day = 1; day < 30; day++) {
      c.advance(DAY);
      expect(auth.isAuthed(pair, host), `day ${day}`).toBe(true);
    }
    c.advance(DAY - 1);
    expect(auth.touchSession(id)).toBe(true);
    c.advance(1);
    expect(auth.touchSession(id)).toBe(false);
    expect(auth.isAuthed(pair, host)).toBe(false);
    expect(ended).toEqual([id]);
  });

  it('a session signed in on a loopback Host idles out after 1 hour and ends after 12 (F18)', () => {
    const c = clock();
    const auth = createAuth({ token: TOKEN, now: c.now });
    for (const host of ['127.0.0.1:7777', 'localhost:5173', '[::1]:7777']) {
      const { cookie: set, key } = auth.login(false, host);
      expect(set, host).toMatch(/; Max-Age=43200$/);
      const pair = cookiePair(set);
      c.advance(HOUR - 1);
      expect(auth.isAuthed(pair, host, key), host).toBe(true);
      c.advance(HOUR);
      expect(auth.isAuthed(pair, host, key), host).toBe(false); // idle for an hour
    }
    const { pair, key } = signIn(auth, 'localhost:7777');
    for (let m = 50; m < 12 * 60; m += 50) {
      c.advance(50 * MIN);
      expect(auth.isAuthed(pair, 'localhost:7777', key), `${m} min`).toBe(true);
    }
    c.advance(50 * MIN); // used every 50 minutes, but now 12.5 hours after sign-in
    expect(auth.isAuthed(pair, 'localhost:7777', key)).toBe(false);
    // The tunnel's sessions keep the long limits.
    const phone = cookiePair(auth.cookie(true, 'abc.trycloudflare.com'));
    c.advance(2 * DAY);
    expect(auth.isAuthed(phone, 'abc.trycloudflare.com')).toBe(true);
  });

  it('the limits are configurable, and loopback ones never exceed the general ones', () => {
    const c = clock();
    const auth = createAuth({
      token: TOKEN, now: c.now, sessionIdleMs: 50_000, sessionMaxAgeMs: 100_000, loopbackIdleMs: 10_000, loopbackMaxAgeMs: 200_000,
    });
    expect(auth.cookie(false, 'abc.trycloudflare.com')).toMatch(/; Max-Age=100$/);
    expect(auth.cookie(false, 'localhost:7777')).toMatch(/; Max-Age=100$/); // capped at sessionMaxAgeMs
    const local = signIn(auth, 'localhost:7777');
    const remote = cookiePair(auth.cookie(false, 'abc.trycloudflare.com'));
    c.advance(10_000);
    expect(auth.isAuthed(local.pair, 'localhost:7777', local.key)).toBe(false);
    expect(auth.isAuthed(remote, 'abc.trycloudflare.com')).toBe(true);
    const short = createAuth({ token: TOKEN, now: c.now, sessionIdleMs: 1000 });
    const { pair, key } = signIn(short, '127.0.0.1:7777');
    c.advance(1000);
    expect(short.isAuthed(pair, '127.0.0.1:7777', key)).toBe(false); // not the 1-hour loopback default
  });

  it('peekSession finds a session without renewing it, and still applies both limits (F21)', () => {
    const c = clock();
    const auth = createAuth({ token: TOKEN, now: c.now, sessionIdleMs: 10 * MIN });
    const host = 'abc.trycloudflare.com';
    const pair = cookiePair(auth.cookie(true, host));
    const id = auth.sessionOf(pair, host)!;
    c.advance(6 * MIN);
    expect(auth.peekSession(pair, host)).toBe(id);
    expect(auth.peekSession(pair, 'other.example')).toBeUndefined();
    c.advance(5 * MIN); // 11 minutes since the last real use
    expect(auth.sessionOf(pair, host)).toBeUndefined();

    const local = createAuth({ token: TOKEN, now: c.now, loopbackIdleMs: 10 * MIN, loopbackMaxAgeMs: 20 * MIN });
    const ended: string[] = [];
    local.onSessionEnd((x) => ended.push(x));
    const { pair: lp, key: lk } = signIn(local, 'localhost:7777');
    const lid = local.sessionOf(lp, 'localhost:7777', lk)!;
    for (let i = 0; i < 3; i++) {
      c.advance(6 * MIN);
      expect(local.isAuthed(lp, 'localhost:7777', lk)).toBe(true);
    }
    c.advance(2 * MIN); // 20 minutes after sign-in
    expect(local.peekSession(lp, 'localhost:7777', lk)).toBeUndefined();
    expect(ended).toEqual([lid]); // the peek ended it
  });
});

describe('one-time login codes (SECURITY-REVIEW F7, PROTOCOL.md P3)', () => {
  it('a code is random, works once, and is not the token', () => {
    const auth = createAuth({ token: TOKEN });
    const { code } = auth.issueCode();
    expect(code).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(code).not.toContain(TOKEN.slice(0, 8));
    expect(auth.issueCode().code).not.toBe(code);
    expect(auth.redeemCode(code)).toBe(true);
    expect(auth.redeemCode(code)).toBe(false);
    expect(auth.redeemCode(TOKEN)).toBe(false);
    expect(auth.redeemCode('')).toBe(false);
    expect(auth.redeemCode('x'.repeat(5000))).toBe(false);
  });

  it('expires after the TTL, and an expired code is used up too', () => {
    let t = 0;
    const auth = createAuth({ token: TOKEN, now: () => t, codeTtlMs: 600_000 });
    const a = auth.issueCode();
    expect(a.expiresAt).toBe(600_000);
    const b = auth.issueCode();
    t = 599_999;
    expect(auth.redeemCode(a.code)).toBe(true);
    t = 600_000;
    expect(auth.redeemCode(b.code)).toBe(false);
  });

  it('only the newest few codes stay valid', () => {
    const auth = createAuth({ token: TOKEN });
    const codes = Array.from({ length: 10 }, () => auth.issueCode().code);
    expect(auth.redeemCode(codes[0]!)).toBe(false);
    expect(auth.redeemCode(codes[1]!)).toBe(false);
    for (const c of codes.slice(2)) expect(auth.redeemCode(c)).toBe(true);
  });
});
