// How the store reaches the server: the session check and the socket. The in-browser mock
// (?mock=1) swaps both through setTransport() before the store starts.
import { WS_PATH, type SessionInfo } from '@claudetrol/shared';
import {
  candidateKey, currentKey, forgetKey, KEY_HEADER, settleCandidate, takeKey, WS_KEY_PREFIX, WS_PROTOCOL,
} from './key';

/** The part of the browser WebSocket the store uses. The mock's MockSocket implements the same surface. */
export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

/** WebSocket.readyState values. */
export const SOCKET_CONNECTING = 0;
export const SOCKET_OPEN = 1;
export const SOCKET_CLOSING = 2;
export const SOCKET_CLOSED = 3;

export type SessionResult =
  | { status: 'ok'; info: SessionInfo }
  | { status: 'unauthorized' }
  /** 429: a wrong cookie from an IP that hit the failure limit (P2, P3). */
  | { status: 'rate_limited' }
  | { status: 'error'; error: string };

export type LogoutResult = { status: 'ok' } | { status: 'error'; error: string };

export interface Transport {
  /** GET /api/session, normalized. Must never reject. */
  checkSession(): Promise<SessionResult>;
  /** POST /api/logout (P3), normalized. Must never reject. 'ok' also when the session had already ended. */
  logout(): Promise<LogoutResult>;
  createSocket(url: string): SocketLike;
  socketUrl(): string;
  /** Shown as conn.mock. */
  mock: boolean;
}

const SESSION_TIMEOUT_MS = 10_000;

const keyHeaders = (key: string | undefined): Record<string, string> => (key ? { [KEY_HEADER]: key } : {});

/** A browser drops a socket that offered protocols and got none, so the server selects the fixed first one. */
function openWebSocket(url: string): SocketLike {
  const key = currentKey();
  const ws = key ? new WebSocket(url, [WS_PROTOCOL, `${WS_KEY_PREFIX}${key}`]) : new WebSocket(url);
  // A real WebSocket has the same members; its handler parameter types are just narrower.
  return ws as unknown as SocketLike;
}

async function fetchSession(): Promise<SessionResult> {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
  const timer = setTimeout(() => ctrl?.abort(), SESSION_TIMEOUT_MS);
  takeKey(); // here, so that nothing can connect before it
  const candidate = candidateKey();
  const key = candidate ?? currentKey();
  try {
    const res = await fetch('/api/session', {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { accept: 'application/json', ...keyHeaders(key) },
      signal: ctrl?.signal,
    });
    if (res.status === 401) {
      // A candidate that fails says nothing about the stored key: ask again with that one.
      if (candidate !== undefined) {
        settleCandidate(candidate, false);
        return fetchSession();
      }
      forgetKey(key);
      return { status: 'unauthorized' };
    }
    if (res.status === 429) return { status: 'rate_limited' };
    if (!res.ok) return { status: 'error', error: `Server answered HTTP ${res.status}` };
    const info = (await res.json()) as SessionInfo;
    if (!info || typeof info !== 'object' || info.ok !== true) {
      return { status: 'error', error: 'Unexpected /api/session response' };
    }
    if (candidate !== undefined) settleCandidate(candidate, true);
    return { status: 'ok', info };
  } catch (err) {
    const aborted = err instanceof Error && err.name === 'AbortError';
    return { status: 'error', error: aborted ? 'Server did not answer' : 'Server unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchLogout(): Promise<LogoutResult> {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
  const timer = setTimeout(() => ctrl?.abort(), SESSION_TIMEOUT_MS);
  const key = currentKey();
  try {
    // fetch, not a <form>: the CSP has form-action 'none'. referrerPolicy 'same-origin' keeps the real Origin,
    // which the server checks: under the page's no-referrer policy a non-cors POST goes out with `Origin: null`,
    // and WebKit may do the same for this one (F24; not yet checked on an iPhone).
    const res = await fetch('/api/logout', {
      method: 'POST',
      credentials: 'same-origin',
      referrerPolicy: 'same-origin',
      cache: 'no-store',
      headers: keyHeaders(key),
      signal: ctrl?.signal,
    });
    // The session is live, but this browser can't show it's the one signed in to it (F101).
    if (res.status === 409) {
      return {
        status: 'error',
        error: 'this browser’s sign-in was replaced or cleared, so the session is still live. Restart Claudetrol '
          + 'on your Mac to end it now. Unused, it ends after an hour.',
      };
    }
    // 401: the session had already ended, which is what the user wanted.
    if (res.status === 204 || res.status === 401 || res.ok) {
      forgetKey(key);
      return { status: 'ok' };
    }
    return { status: 'error', error: `Server answered HTTP ${res.status}` };
  } catch (err) {
    const aborted = err instanceof Error && err.name === 'AbortError';
    return { status: 'error', error: aborted ? 'Server did not answer' : 'Server unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

function defaultSocketUrl(): string {
  if (typeof location === 'undefined') return `ws://localhost${WS_PATH}`;
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${WS_PATH}`;
}

export const defaultTransport: Transport = {
  checkSession: fetchSession,
  logout: fetchLogout,
  createSocket: openWebSocket,
  socketUrl: defaultSocketUrl,
  mock: false,
};
