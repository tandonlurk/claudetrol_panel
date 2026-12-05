// WebSocket endpoint (A2): upgrade auth, per-client subscriptions, message validation and dispatch.
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import { STATUS_CODES } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import {
  KEYS, MAX_HISTORY_LINES, MAX_INPUT_BYTES, PROTOCOL_VERSION, SETTABLE_MODES, WS_PATH,
  type AckMsg, type ClientMsg, type Key, type PaneInfo, type ServerMsg, type SettableMode,
} from '@claudetrol/shared';
import { createHostPolicy } from './hosts';
import type { PaneEvent, ScreenSnapshot, ServerDeps } from './types';

export interface WebSocketOptions {
  /** Terminate a client that sent nothing for this long. Default 60s. */
  idleTimeoutMs?: number;
  /** How often to check for idle clients. Default 10s. */
  sweepIntervalMs?: number;
  /** Drop a client whose unsent data would pass this (it stopped reading). Default 16 MiB. */
  maxBufferedBytes?: number;
}

export interface WebSocketHandle {
  wss: WebSocketServer;
  /** Number of open client connections. */
  clientCount(): number;
  close(): void;
}

/** Skip `screen` pushes to a client whose send buffer is this backed up (snapshots supersede each other). */
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
/** Past this, acks and history replies can't be skipped, so the client is dropped instead (F13). */
const HARD_MAX_BUFFERED_BYTES = 16 * 1024 * 1024;
/** Generous: a 64 KiB text can grow ~6x when JSON-escaped. */
const MAX_PAYLOAD_BYTES = 1024 * 1024;
const MAX_ID_LEN = 128;
const PANE_ID_RE = /^%\d{1,10}$/;
const MAX_SUBSCRIBE_PANES = 256;
const MAX_KEYS_PER_MSG = 64;
/** Socket traffic counts as use of the session (idle expiry), at most this often. */
const SESSION_TOUCH_MS = 60_000;
/** Close code when the socket's session ended (logout, idle expiry): stop reconnecting (P3). */
export const CLOSE_SIGNED_OUT = 4401;

const KEY_SET: ReadonlySet<string> = new Set(KEYS);
const MODE_SET: ReadonlySet<string> = new Set(SETTABLE_MODES);
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cache-Control': 'no-store',
};

// ---------- origin check ----------

function defaultPort(protocol: string): string {
  return protocol === 'https:' || protocol === 'wss:' ? '443' : '80';
}

/**
 * Same-origin check for the upgrade: Origin's host and port must equal Host's (ports normalized).
 * No loopback exception: cookies aren't port-scoped, so any page on another localhost port could otherwise
 * drive the panes (SECURITY-REVIEW F1). The Vite dev proxy keeps the browser's Host, so it still matches.
 */
export function originAllowed(origin: string | undefined, host: string | undefined): boolean {
  if (!origin || !host) return false;
  let o: URL;
  let h: URL;
  try {
    o = new URL(origin);
    h = new URL(`${o.protocol === 'https:' ? 'https' : 'http'}://${host}`);
  } catch {
    return false;
  }
  if (o.protocol !== 'http:' && o.protocol !== 'https:') return false;
  const oHost = o.hostname.toLowerCase();
  const hHost = h.hostname.toLowerCase();
  const oPort = o.port || defaultPort(o.protocol);
  const hPort = h.port || defaultPort(o.protocol);
  return oHost === hHost && oPort === hPort;
}

// ---------- message validation ----------

export type ParseResult =
  | { ok: true; msg: ClientMsg }
  /** `id` is set when the message carried a usable id, so the caller can ack instead of erroring. */
  | { ok: false; error: string; id?: string };

function isId(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= MAX_ID_LEN;
}

/**
 * tmux pane ids are `%<n>`. Strict, because pane ids end up in tmux argv, where tmux itself treats a
 * trailing `;` as a command separator (SECURITY-REVIEW F8).
 */
function isPaneId(v: unknown): v is string {
  return typeof v === 'string' && PANE_ID_RE.test(v);
}

function paneList(v: unknown, field: string): string[] | string {
  if (!Array.isArray(v)) return `${field} must be an array of pane ids`;
  if (v.length > MAX_SUBSCRIBE_PANES) return `${field} has too many panes`;
  if (!v.every(isPaneId)) return `${field} must be an array of pane ids`;
  return [...new Set(v)];
}

/** Strict validation of a client message against shared/src/protocol.ts. */
export function parseClientMessage(raw: string): ParseResult {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'invalid JSON' };
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return { ok: false, error: 'message must be a JSON object' };
  }
  const m = data as Record<string, unknown>;
  const t = m.t;

  if (t === 'ping') return { ok: true, msg: { t: 'ping' } };

  if (t === 'subscribe') {
    const live = paneList(m.live, 'live');
    if (typeof live === 'string') return { ok: false, error: live };
    const preview = paneList(m.preview, 'preview');
    if (typeof preview === 'string') return { ok: false, error: preview };
    return { ok: true, msg: { t: 'subscribe', live, preview } };
  }

  if (t !== 'input' && t !== 'keys' && t !== 'setMode' && t !== 'history') {
    return { ok: false, error: typeof t === 'string' ? `unknown message type: ${t.slice(0, 32)}` : 'missing message type' };
  }
  if (!isId(m.id)) return { ok: false, error: `${t}: id must be a non-empty string` };
  const id = m.id;
  const fail = (error: string): ParseResult => ({ ok: false, error: `${t}: ${error}`, id });
  if (!isPaneId(m.pane)) return fail('pane must be a pane id string');
  const pane = m.pane;

  switch (t) {
    case 'input': {
      if (typeof m.text !== 'string') return fail('text must be a string');
      if (Buffer.byteLength(m.text, 'utf8') > MAX_INPUT_BYTES) return fail(`text exceeds ${MAX_INPUT_BYTES} bytes`);
      if (typeof m.submit !== 'boolean') return fail('submit must be a boolean');
      return { ok: true, msg: { t, id, pane, text: m.text, submit: m.submit } };
    }
    case 'keys': {
      const keys = m.keys;
      if (!Array.isArray(keys) || keys.length === 0) return fail('keys must be a non-empty array');
      if (keys.length > MAX_KEYS_PER_MSG) return fail('too many keys');
      for (const k of keys) {
        if (typeof k !== 'string' || !KEY_SET.has(k)) return fail(`invalid key: ${String(k).slice(0, 16)}`);
      }
      return { ok: true, msg: { t, id, pane, keys: keys as Key[] } };
    }
    case 'setMode': {
      if (typeof m.mode !== 'string' || !MODE_SET.has(m.mode)) return fail('invalid mode');
      return { ok: true, msg: { t, id, pane, mode: m.mode as SettableMode } };
    }
    case 'history': {
      if (typeof m.lines !== 'number' || !Number.isFinite(m.lines)) return fail('lines must be a number');
      const lines = Math.min(MAX_HISTORY_LINES, Math.max(1, Math.floor(m.lines)));
      return { ok: true, msg: { t, id, pane, lines } };
    }
  }
}

// ---------- server ----------

interface Client {
  id: string;
  ws: WebSocket;
  /** Auth session this socket was opened with (auth.sessionOf). */
  sessionId: string;
  lastTouch: number;
  /** live ∪ preview of the client's latest subscribe. */
  panes: Set<string>;
  lastSeen: number;
}

function rejectUpgrade(socket: Duplex, status: number): void {
  const body = `${STATUS_CODES[status] ?? 'Error'}\n`;
  const head = [
    `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ''}`,
    'Connection: close',
    'Content-Type: text/plain; charset=utf-8',
    `Content-Length: ${Buffer.byteLength(body)}`,
    ...Object.entries(SECURITY_HEADERS).map(([k, v]) => `${k}: ${v}`),
  ];
  if (status === 429) head.push('Retry-After: 60');
  if (!socket.writable) {
    socket.destroy();
    return;
  }
  socket.once('finish', () => socket.destroy());
  socket.end(`${head.join('\r\n')}\r\n\r\n${body}`);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function attachWebSocket(server: Server, deps: ServerDeps, opts: WebSocketOptions = {}): WebSocketHandle {
  const { store, actions, auth, serverVersion } = deps;
  const idleTimeoutMs = opts.idleTimeoutMs ?? 60_000;
  const sweepIntervalMs = opts.sweepIntervalMs ?? Math.min(10_000, idleTimeoutMs);
  const hardMaxBuffered = opts.maxBufferedBytes ?? HARD_MAX_BUFFERED_BYTES;
  const hosts = deps.hosts ?? createHostPolicy({ bindHost: '127.0.0.1' });
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES });
  const clients = new Set<Client>();

  function sendRaw(c: Client, json: string): void {
    if (c.ws.readyState !== WebSocket.OPEN) return;
    if (c.ws.bufferedAmount + json.length > hardMaxBuffered) {
      // A client that stopped reading would otherwise make us buffer replies without bound.
      console.warn('[claudetrol] dropping a WebSocket client that stopped reading (send buffer full)');
      c.ws.terminate();
      return;
    }
    c.ws.send(json);
  }
  function send(c: Client, msg: ServerMsg): void {
    sendRaw(c, JSON.stringify(msg));
  }
  function ack(c: Client, msg: Omit<AckMsg, 't'>): void {
    send(c, { t: 'ack', ...msg });
  }
  function screenMsg(s: ScreenSnapshot): ServerMsg {
    return { t: 'screen', pane: s.pane, seq: s.seq, lines: s.lines, ...(s.cursor ? { cursor: s.cursor } : {}) };
  }

  // ----- store fan-out -----
  const onPanes = (panes: PaneInfo[]): void => {
    const json = JSON.stringify({ t: 'panes', panes } satisfies ServerMsg);
    for (const c of clients) sendRaw(c, json);
  };
  const onScreen = (s: ScreenSnapshot): void => {
    let json: string | undefined;
    for (const c of clients) {
      if (!c.panes.has(s.pane) || c.ws.bufferedAmount > MAX_BUFFERED_BYTES) continue;
      json ??= JSON.stringify(screenMsg(s));
      sendRaw(c, json);
    }
  };
  const onEvent = (e: PaneEvent): void => {
    const msg: ServerMsg = { t: 'event', pane: e.pane, kind: e.kind, at: e.at, ...(e.message !== undefined ? { message: e.message } : {}) };
    const json = JSON.stringify(msg);
    for (const c of clients) sendRaw(c, json);
  };
  store.on('panes', onPanes);
  store.on('screen', onScreen);
  store.on('event', onEvent);

  // ----- upgrade gate -----
  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    socket.on('error', () => socket.destroy());
    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname !== WS_PATH || req.method !== 'GET') {
      socket.destroy();
      return;
    }
    if (!hosts.allows(req.headers.host)) return rejectUpgrade(socket, 421); // DNS rebinding (F10)
    // Credentials first: a valid cookie is never rate-limited, only wrong cookies are (F5). No cookie at
    // all is "not signed in", not an attempt, so it isn't counted.
    const sessionId = auth.sessionOf(req.headers.cookie, req.headers.host);
    if (sessionId === undefined) {
      if (!auth.hasCookie(req.headers.cookie)) return rejectUpgrade(socket, 401);
      const ip = auth.clientIp(req.headers, req.socket.remoteAddress);
      if (auth.isRateLimited(ip)) return rejectUpgrade(socket, 429);
      auth.recordFailure(ip);
      return rejectUpgrade(socket, 401);
    }
    if (!originAllowed(req.headers.origin, req.headers.host)) return rejectUpgrade(socket, 403);
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, sessionId));
  };
  server.on('upgrade', onUpgrade);

  // ----- per connection -----
  function onConnection(ws: WebSocket, sessionId: string): void {
    const c: Client = { id: randomUUID(), ws, sessionId, lastTouch: Date.now(), panes: new Set(), lastSeen: Date.now() };
    clients.add(c);
    ws.on('error', () => { /* 'close' follows; nothing to do */ });
    ws.on('close', () => {
      clients.delete(c);
      store.removeClient(c.id);
    });
    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (!clients.has(c)) return; // signed out: the socket is closing, ignore anything still in flight
      c.lastSeen = Date.now();
      if (c.lastSeen - c.lastTouch >= SESSION_TOUCH_MS) {
        c.lastTouch = c.lastSeen;
        if (!auth.touchSession(c.sessionId)) return closeSignedOut(c);
      }
      if (isBinary) return send(c, { t: 'error', message: 'binary messages are not supported' });
      const buf = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
      handleMessage(c, buf.toString('utf8'));
    });
    send(c, { t: 'hello', protocol: PROTOCOL_VERSION, serverVersion, panes: store.getPanes() });
  }

  function handleMessage(c: Client, text: string): void {
    const parsed = parseClientMessage(text);
    if (!parsed.ok) {
      if (parsed.id !== undefined) ack(c, { id: parsed.id, ok: false, error: parsed.error });
      else send(c, { t: 'error', message: parsed.error });
      return;
    }
    const msg = parsed.msg;
    if (msg.t === 'ping') return send(c, { t: 'pong' });
    if (msg.t === 'subscribe') {
      const next = new Set([...msg.live, ...msg.preview]);
      const added = [...next].filter((p) => !c.panes.has(p));
      c.panes = next;
      store.setInterest(c.id, msg.live, msg.preview);
      for (const p of added) {
        const s = store.getScreen(p);
        if (s) send(c, screenMsg(s));
      }
      return;
    }

    const { id, pane } = msg;
    if (!store.hasPane(pane)) return ack(c, { id, ok: false, error: 'unknown pane' });
    // Actions are invoked synchronously here so per-pane ordering follows message order.
    let work: Promise<Omit<AckMsg, 't' | 'id'>>;
    try {
      switch (msg.t) {
        case 'input':
          work = actions.input(pane, msg.text, msg.submit).then(() => ({ ok: true }));
          break;
        case 'keys':
          work = actions.keys(pane, msg.keys).then(() => ({ ok: true }));
          break;
        case 'setMode':
          work = actions.setMode(pane, msg.mode).then((r) => ({
            ok: r.ok, mode: r.mode, ...(r.error !== undefined ? { error: r.error } : {}),
          }));
          break;
        case 'history':
          work = actions.history(pane, msg.lines).then((cap) => {
            send(c, { t: 'screen', pane, seq: store.getScreen(pane)?.seq ?? 0, lines: cap.lines, history: true });
            return { ok: true };
          });
          break;
      }
    } catch (err) {
      work = Promise.reject(err);
    }
    work.then(
      (r) => ack(c, { id, ...r }),
      (err: unknown) => ack(c, { id, ok: false, error: errorMessage(err) }),
    );
  }

  // ----- sessions (P3): logout or idle expiry closes that session's sockets -----
  function closeSignedOut(c: Client): void {
    clients.delete(c);
    store.removeClient(c.id);
    c.ws.close(CLOSE_SIGNED_OUT, 'signed out');
  }
  const offSessionEnd = auth.onSessionEnd((id) => {
    for (const c of [...clients]) if (c.sessionId === id) closeSignedOut(c);
  });

  // ----- heartbeat -----
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const c of clients) {
      if (now - c.lastSeen > idleTimeoutMs) c.ws.terminate();
    }
  }, sweepIntervalMs);
  sweep.unref();

  return {
    wss,
    clientCount: () => clients.size,
    close() {
      clearInterval(sweep);
      offSessionEnd();
      server.off('upgrade', onUpgrade);
      store.off('panes', onPanes);
      store.off('screen', onScreen);
      store.off('event', onEvent);
      for (const c of clients) {
        c.ws.terminate();
        store.removeClient(c.id);
      }
      clients.clear();
      wss.close();
    },
  };
}
