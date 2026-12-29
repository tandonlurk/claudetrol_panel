// Token check, login codes, per-login sessions and per-IP failure rate limiting (A2; F6/F7 in PROTOCOL.md P3).
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { hostOf, isLoopbackHost } from './hosts';
import type { Auth, AuthOptions, DeviceLabel, LoginCode } from './types';

export const COOKIE_NAME = 'ct_auth';
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const DEFAULT_CODE_TTL_MS = 10 * 60 * 1000;
// A session ends when it has been idle this long, or this long after sign-in, whichever comes first.
const DEFAULT_SESSION_IDLE_MS = 7 * DAY_MS;
const DEFAULT_SESSION_MAX_AGE_MS = 30 * DAY_MS;
// Sessions signed in on a loopback Host are short: their cookie reaches every local port (SECURITY-REVIEW F18).
const DEFAULT_LOOPBACK_IDLE_MS = HOUR_MS;
const DEFAULT_LOOPBACK_MAX_AGE_MS = 12 * HOUR_MS;
/** Codes outstanding at once: the terminal's links, the setup page's and a phone's (P19). Older ones are dropped. */
const MAX_CODES = 8;
/**
 * A session whose browser signed in again lives on this long. Ending it at once could make the browser's other tabs
 * ask with the old cookie before the new one has arrived, and the 401 would clear the new one.
 */
const REPLACED_GRACE_MS = 30_000;
const UNKNOWN_DEVICE: DeviceLabel = { name: 'Browser', type: 'computer' };
/** Live sessions kept; past this the least recently used one ends. */
const MAX_SESSIONS = 1000;
/** Session cookie values: 32 random bytes, hex. */
const SESSION_VALUE_RE = /^[0-9a-f]{64}$/;
/** Rate-limiter table size. Past it, new keys share one bucket, so memory and per-request work stay bounded (F4). */
const MAX_KEYS = 10_000;
const OVERFLOW_KEY = '\0overflow';
/** Only this many ct_auth values in one Cookie header are hashed (F4: a 16 KB header of junk values). */
const MAX_COOKIE_VALUES = 4;
/** A longer presented key isn't one of ours (they are 22 characters), and isn't hashed. */
const MAX_SESSION_KEY_CHARS = 64;
/** Longest textual IP address (IPv4-mapped IPv6); longer keys are truncated. */
const MAX_KEY_LENGTH = 45;

/** Map key for a secret value. Lookups by hash don't reveal anything about the stored values' bytes. */
const digest = (v: string): string => createHash('sha256').update(v, 'utf8').digest('hex');

/** Lowercased Host header, for binding a session to the host it was issued on. */
const normHost = (host: string | undefined): string | undefined => host?.trim().toLowerCase() || undefined;

/** Constant-time string compare that doesn't leak length (both sides hashed to 32 bytes first). */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ha, hb);
}

/** Value of cookie `name` from a Cookie header (all occurrences, since browsers may send duplicates). */
function cookieValues(header: string | undefined, name: string): string[] {
  if (!header) return [];
  const out: string[] = [];
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    let v = part.slice(eq + 1).trim();
    if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) v = v.slice(1, -1);
    out.push(v);
  }
  return out;
}

function firstHeader(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

export function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  const a = addr.startsWith('::ffff:') ? addr.slice(7) : addr;
  return a === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(a);
}

/** Expand an IPv6 address to 8 hextets, or undefined if it doesn't parse. */
function ipv6Hextets(addr: string): string[] | undefined {
  const a = addr.replace(/%.*$/, '').toLowerCase(); // drop a zone id (fe80::1%en0)
  if (!/^[0-9a-f:.]+$/.test(a)) return undefined;
  const halves = a.split('::');
  if (halves.length > 2) return undefined;
  const part = (h: string) => (h === '' ? [] : h.split(':'));
  const head = part(halves[0]!);
  const tail = halves.length === 2 ? part(halves[1]!) : [];
  // An embedded IPv4 tail (::ffff:1.2.3.4) counts as two hextets.
  const width = (xs: string[]) => xs.reduce((n, x) => n + (x.includes('.') ? 2 : 1), 0);
  const missing = 8 - width(head) - width(tail);
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined;
  const all = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  return all.every((x) => /^[0-9a-f]{1,4}$/.test(x) || x.includes('.')) ? all : undefined;
}

/**
 * Rate-limiter key for a client address: IPv4 as is, IPv6 grouped by /64 (one host usually
 * controls a whole /64, so per-address keys would be free to mint), capped in length.
 */
export function ipKey(addr: string): string {
  const a = addr.trim().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');
  if (a.includes(':')) {
    const h = ipv6Hextets(a);
    if (h) return `${h.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, '')).join(':')}::/64`;
  }
  return a.slice(0, MAX_KEY_LENGTH) || 'unknown';
}

export function createAuth(opts: AuthOptions): Auth {
  const { token } = opts;
  const maxFailures = opts.maxFailures ?? 10;
  const windowMs = opts.windowMs ?? 60_000;
  const codeTtlMs = opts.codeTtlMs ?? DEFAULT_CODE_TTL_MS;
  const sessionIdleMs = opts.sessionIdleMs ?? DEFAULT_SESSION_IDLE_MS;
  const sessionMaxAgeMs = opts.sessionMaxAgeMs ?? DEFAULT_SESSION_MAX_AGE_MS;
  // Never looser than the limits for every session.
  const loopbackIdleMs = Math.min(opts.loopbackIdleMs ?? DEFAULT_LOOPBACK_IDLE_MS, sessionIdleMs);
  const loopbackMaxAgeMs = Math.min(opts.loopbackMaxAgeMs ?? DEFAULT_LOOPBACK_MAX_AGE_MS, sessionMaxAgeMs);
  const now = opts.now ?? Date.now;

  // One-time login codes and sessions live only in memory, keyed by a hash of their value, so a restart
  // (and so --rotate-token) ends them all. Insertion order = age (Maps keep it), which the caps use.
  const codes = new Map<string, number>(); // digest(code) -> expiresAt
  interface Session {
    host: string | undefined; lastSeen: number; idleMs: number; expiresAt: number;
    /** digest(key), on a loopback Host: the cookie alone isn't enough there (F18). */
    key?: string;
    publicId: string; signedInAt: number; device: DeviceLabel;
    /** The browser has signed in again since: the id of that session. */
    replacedBy?: string;
    link?: string;
  }
  const sessions = new Map<string, Session>(); // id = digest(cookie value) -> session
  const endListeners = new Set<(id: string) => void>();
  const changeListeners = new Set<() => void>();
  const changed = (): void => {
    for (const l of changeListeners) {
      try { l(); } catch { /* the list on someone's screen is late, no more */ }
    }
  };

  function endSession(id: string): void {
    if (!sessions.delete(id)) return;
    for (const l of endListeners) {
      try { l(id); } catch { /* a listener's failure must not keep the session alive */ }
    }
    // One device to the user: removing it has to cut off its older tabs as well.
    for (const [old, s] of [...sessions]) if (s.replacedBy === id) endSession(old);
    changed();
  }
  /** The session if it's live (ending it if it went idle or reached its lifetime), without touching it. */
  function liveSession(id: string): Session | undefined {
    const s = sessions.get(id);
    const t = now();
    if (s && (t - s.lastSeen >= s.idleMs || t >= s.expiresAt)) {
      endSession(id);
      return undefined;
    }
    return s;
  }
  function touch(id: string, s: Session): void {
    s.lastSeen = now();
    sessions.delete(id); // move to the end: most recently used
    sessions.set(id, s);
  }
  /** Ids of the live sessions the Cookie header names, whatever their Host and key. */
  function cookieSessions(cookieHeader: string | undefined): string[] {
    // Only well-formed values are looked up, and at most MAX_COOKIE_VALUES of them (F4: junk headers stay cheap).
    return cookieValues(cookieHeader, COOKIE_NAME).slice(0, MAX_COOKIE_VALUES)
      .filter((v) => SESSION_VALUE_RE.test(v)).map(digest).filter((id) => liveSession(id) !== undefined);
  }
  /** A session bound to a Host needs that Host; a request without one doesn't match it. */
  function onHost(cookieHeader: string | undefined, host: string | undefined): string[] {
    const h = normHost(host);
    return cookieSessions(cookieHeader).filter((id) => {
      const s = sessions.get(id)!;
      return s.host === undefined || s.host === h;
    });
  }
  function findSession(cookieHeader: string | undefined, host?: string, key?: string): string | undefined {
    const given = key !== undefined && key.length <= MAX_SESSION_KEY_CHARS ? digest(key) : undefined;
    return onHost(cookieHeader, host).find((id) => {
      const need = sessions.get(id)!.key;
      return need === undefined || (given !== undefined && safeEqual(given, need));
    });
  }

  function sessionOf(cookieHeader: string | undefined, host?: string, key?: string): string | undefined {
    const id = findSession(cookieHeader, host, key);
    if (id !== undefined) touch(id, sessions.get(id)!);
    return id;
  }

  const sessionSweep = setInterval(() => {
    for (const id of [...sessions.keys()]) liveSession(id);
    const t = now();
    for (const [k, exp] of codes) if (t >= exp) codes.delete(k);
  }, Math.min(HOUR_MS, sessionIdleMs, loopbackIdleMs));
  sessionSweep.unref();
  // Sliding window per key, but each list keeps at most `maxFailures` timestamps (only the newest
  // ones matter), and expired keys are swept on a timer rather than on every request (F4).
  const failures = new Map<string, number[]>();
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [k, list] of failures) if (now - list[list.length - 1]! >= windowMs) failures.delete(k);
  }, windowMs);
  sweep.unref();

  const keyFor = (ip: string): string => (failures.has(ip) || failures.size < MAX_KEYS ? ip : OVERFLOW_KEY);
  const recentCount = (list: number[] | undefined, now: number): number =>
    list ? list.filter((t) => now - t < windowMs).length : 0;

  const login: Auth['login'] = (secure, host, opts = {}) => {
    const old = onHost(opts.replaces, host);
    const value = randomBytes(32).toString('hex');
    const loopback = isLoopbackHost(host);
    const key = loopback ? randomBytes(16).toString('base64url') : undefined;
    const maxAgeMs = loopback ? loopbackMaxAgeMs : sessionMaxAgeMs;
    const t = now();
    const newId = digest(value);
    sessions.set(newId, {
      host: normHost(host), lastSeen: t, idleMs: loopback ? loopbackIdleMs : sessionIdleMs, expiresAt: t + maxAgeMs,
      ...(key !== undefined ? { key: digest(key) } : {}),
      publicId: randomBytes(9).toString('base64url'), signedInAt: t, device: opts.device ?? UNKNOWN_DEVICE,
      ...(opts.link !== undefined ? { link: opts.link } : {}),
    });
    if (opts.link !== undefined) for (const [id, s] of [...sessions]) if (s.link === opts.link && id !== newId) endSession(id);
    for (const id of old) {
      sessions.get(id)!.replacedBy = newId;
      setTimeout(() => endSession(id), REPLACED_GRACE_MS).unref();
    }
    while (sessions.size > MAX_SESSIONS) endSession(sessions.keys().next().value!);
    changed();
    // The browser drops the cookie when the session reaches its lifetime, not later.
    const cookie = `${COOKIE_NAME}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAgeMs / 1000)}`
      + (secure ? '; Secure' : '');
    return key !== undefined ? { cookie, key } : { cookie };
  };

  return {
    checkToken(candidate) {
      if (typeof candidate !== 'string' || candidate.length === 0) return false;
      return safeEqual(candidate, token);
    },

    issueCode(): LoginCode {
      const code = randomBytes(16).toString('base64url');
      const expiresAt = now() + codeTtlMs;
      codes.set(digest(code), expiresAt);
      while (codes.size > MAX_CODES) codes.delete(codes.keys().next().value!);
      return { code, expiresAt };
    },

    redeemCode(candidate) {
      if (typeof candidate !== 'string' || candidate.length === 0 || candidate.length > 64) return false;
      const key = digest(candidate);
      const exp = codes.get(key);
      if (exp === undefined) return false;
      codes.delete(key); // single use, even if it turns out to be expired
      return now() < exp;
    },

    revokeCode(code) {
      codes.delete(digest(code));
    },

    isAuthed(cookieHeader, host, key) {
      return sessionOf(cookieHeader, host, key) !== undefined;
    },

    isCookieAuthed(cookieHeader, host) {
      const id = onHost(cookieHeader, host)[0];
      if (id === undefined) return false;
      // Without the key it isn't use of a keyed session: another port's copy mustn't keep it alive (F18).
      const s = sessions.get(id)!;
      if (s.key === undefined) touch(id, s);
      return true;
    },

    holdsLiveSession(cookieHeader) {
      return cookieSessions(cookieHeader).length > 0;
    },

    sessionOf,

    peekSession: findSession,

    touchSession(id) {
      const s = liveSession(id);
      if (!s) return false;
      touch(id, s);
      return true;
    },

    hasCookie(cookieHeader) {
      return cookieValues(cookieHeader, COOKIE_NAME).length > 0;
    },

    login,

    cookie(secure, host) {
      return login(secure, host).cookie;
    },

    clearCookie(secure) {
      return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` + (secure ? '; Secure' : '');
    },

    logout(cookieHeader, host, key) {
      const id = findSession(cookieHeader, host, key);
      if (id !== undefined) endSession(id);
      return id;
    },

    sessions() {
      return [...sessions.keys()].flatMap((id) => {
        const s = liveSession(id);
        if (!s || s.replacedBy !== undefined) return [];
        return [{ id, publicId: s.publicId, signedInAt: s.signedInAt, lastSeen: s.lastSeen, ...s.device, ...(s.link !== undefined ? { link: s.link } : {}) }];
      }).sort((a, b) => b.signedInAt - a.signedInAt);
    },

    linkedAs(id) {
      const s = sessions.get(id);
      return s?.link !== undefined ? s.device.name : undefined;
    },

    endPublic(publicId) {
      const id = [...sessions].find(([, s]) => s.publicId === publicId)?.[0];
      if (id === undefined || !liveSession(id)) return false;
      endSession(id);
      return true;
    },

    endOnHost(hostname) {
      for (const [id, s] of [...sessions]) if (hostOf(s.host) === hostname) endSession(id);
    },

    onSessionsChange(listener) {
      changeListeners.add(listener);
      return () => { changeListeners.delete(listener); };
    },

    onSessionEnd(listener) {
      endListeners.add(listener);
      return () => { endListeners.delete(listener); };
    },

    clientIp(headers, remoteAddress) {
      let peer = remoteAddress || 'unknown';
      if (peer.startsWith('::ffff:')) peer = peer.slice(7);
      // cf-connecting-ip is only trustworthy when cloudflared (a loopback peer) set it; anyone
      // else reaching a non-loopback --host could put any value there and mint fresh keys.
      const cf = isLoopbackAddress(peer) ? firstHeader(headers['cf-connecting-ip'])?.trim() : undefined;
      return ipKey(cf || peer);
    },

    isRateLimited(ip) {
      return recentCount(failures.get(keyFor(ip)), Date.now()) >= maxFailures;
    },

    recordFailure(ip) {
      const now = Date.now();
      const key = keyFor(ip);
      const list = (failures.get(key) ?? []).filter((t) => now - t < windowMs);
      list.push(now);
      if (list.length > maxFailures) list.splice(0, list.length - maxFailures);
      failures.set(key, list);
    },
  };
}
