// How the store reaches the server: the session check and the socket. The in-browser mock
// (?mock=1) swaps both through setTransport() before the store starts.
import { WS_PATH, type SessionInfo } from '@claudetrol/shared';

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

async function fetchSession(): Promise<SessionResult> {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
  const timer = setTimeout(() => ctrl?.abort(), SESSION_TIMEOUT_MS);
  try {
    const res = await fetch('/api/session', {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { accept: 'application/json' },
      signal: ctrl?.signal,
    });
    if (res.status === 401) return { status: 'unauthorized' };
    if (res.status === 429) return { status: 'rate_limited' };
    if (!res.ok) return { status: 'error', error: `Server answered HTTP ${res.status}` };
    const info = (await res.json()) as SessionInfo;
    if (!info || typeof info !== 'object' || info.ok !== true) {
      return { status: 'error', error: 'Unexpected /api/session response' };
    }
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
  try {
    // fetch, not a <form>: the CSP has form-action 'none'. referrerPolicy 'same-origin' keeps the real Origin,
    // which the server checks: under the page's no-referrer policy a non-cors POST goes out with `Origin: null`,
    // and WebKit may do the same for this one (F24; not yet checked on an iPhone).
    const res = await fetch('/api/logout', {
      method: 'POST',
      credentials: 'same-origin',
      referrerPolicy: 'same-origin',
      cache: 'no-store',
      signal: ctrl?.signal,
    });
    // 401: the session had already ended, which is what the user wanted.
    if (res.status === 204 || res.status === 401 || res.ok) return { status: 'ok' };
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
  // A real WebSocket has the same members; its handler parameter types are just narrower.
  createSocket: (url) => new WebSocket(url) as unknown as SocketLike,
  socketUrl: defaultSocketUrl,
  mock: false,
};
