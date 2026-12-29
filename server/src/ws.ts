// WebSocket endpoint (A2): upgrade auth, per-client subscriptions, message validation and dispatch.
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import { STATUS_CODES } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import {
  FEATURE_DEVICES, FEATURE_FILES, KEYS, MAX_HISTORY_LINES, MAX_INPUT_BYTES, PROTOCOL_VERSION, SETTABLE_MODES, WS_PATH,
  type AckMsg, type ClientMsg, type HostInfo, type Key, type PaneInfo, type ServerMsg, type SettableMode,
  type DevicesReplyMsg, type DevicesRequest, type FilesReplyMsg, type FilesResultMsg, type FilesRequest, type HostRequest, type TransfersMsg,
} from '@claudetrol/shared';
import { MAX_QUEUE_DEPTH } from './actions';
import { PEER_NAME_RE } from './config';
import { parseDevicesRequest } from './devices';
import { describeError, FilesError } from './files/errors';
import { parseFilesRequest, parseHostRequest } from './files/parse';
import { remoteError } from './peers';
import type { RemoteHost } from './files/service';
import { createHostPolicy, isLoopbackHost } from './hosts';
import { keyFromProtocols, requestIsSecure, WS_PROTOCOL } from './request';
import type { PaneEvent, ScreenSnapshot, ServerDeps } from './types';

export interface WebSocketOptions {
  /** Terminate a client that sent nothing for this long. Default 60s. */
  idleTimeoutMs?: number;
  /** How often to check for idle clients. Default 10s. */
  sweepIntervalMs?: number;
  /** Drop a client that already has more than this unsent when the next message goes out (it stopped reading). Default 16 MiB. */
  maxBufferedBytes?: number;
  /** Drop a client whose backlog keeps a history reply waiting this long. Default 120s, the app's own history wait. */
  historyDrainMs?: number;
}

export interface WebSocketHandle {
  wss: WebSocketServer;
  /** Number of open client connections. */
  clientCount(): number;
  close(): void;
}

/** Hold back `screen` pushes to a client whose send buffer is this backed up (snapshots supersede each other). */
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
/** How often a client with held-back screens is checked for room to send them (the live poll rate). */
const HELD_RETRY_MS = 200;
/** Past this, acks and history replies can't be skipped, so the client is dropped instead (F13). */
const HARD_MAX_BUFFERED_BYTES = 16 * 1024 * 1024;
const HISTORY_DRAIN_MS = 120_000;
/** Largest history reply, in bytes of JSON. Well under the drop limit, so one reply can't trip it (F20). */
export const MAX_HISTORY_REPLY_BYTES = 8 * 1024 * 1024;
/** Generous: a 64 KiB text can grow ~6x when JSON-escaped. */
const MAX_PAYLOAD_BYTES = 1024 * 1024;
const MAX_ID_LEN = 128;
/** `%3`, or `air:%3` for a pane on a peer (P15). The host part is checked against the peers when it's used. */
const PANE_ID_RE = /^(?:[a-z0-9][a-z0-9_-]{0,31}:)?%\d{1,10}$/;
const MAX_SUBSCRIBE_PANES = 256;
const MAX_KEYS_PER_MSG = 64;
/** Socket traffic counts as use of the session (idle expiry), at most this often. */
const SESSION_TOUCH_MS = 60_000;
/** Close code when the socket's session ended (logout, idle expiry): stop reconnecting (P3). */
export const CLOSE_SIGNED_OUT = 4401;

/** File requests one client may have running. */
const MAX_FILES_REQUESTS = 16;
/** A hub that doesn't answer a file request for this long. */
const FILES_CALL_MS = 20_000;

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
 * `secure` is requestIsSecure(): the schemes must agree too (F21).
 */
export function originAllowed(origin: string | undefined, host: string | undefined, secure = false): boolean {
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
  // A plain-http page injected on the phone's network must not count as the tunnel's own.
  if (secure && o.protocol === 'http:') return false;
  // The other way round only on loopback: elsewhere a proxy may not say it took https, and refusing would
  // lock the user out, while nobody else can serve that https origin.
  if (!secure && o.protocol === 'https:' && isLoopbackHost(host)) return false;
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

  if (t === 'files') {
    if (!isId(m.id)) return { ok: false, error: 'files: id must be a non-empty string' };
    const req = parseFilesRequest(m.req) ?? parseHostRequest(m.req);
    // Answered as a failed request, not an `error`, so the asker doesn't wait for a reply that never comes.
    return { ok: true, msg: { t, id: m.id, req: req as FilesRequest | HostRequest } };
  }
  if (t === 'filesOffer') {
    if (typeof m.name !== 'string' || !m.name || m.name.length > 64) return { ok: false, error: 'filesOffer: bad name' };
    return { ok: true, msg: { t, name: m.name } };
  }
  if (t === 'filesResult') {
    if (!isId(m.id)) return { ok: false, error: 'filesResult: id must be a non-empty string' };
    return { ok: true, msg: m as unknown as FilesResultMsg };
  }

  if (t === 'devices') {
    if (!isId(m.id)) return { ok: false, error: 'devices: id must be a non-empty string' };
    return { ok: true, msg: { t, id: m.id, req: parseDevicesRequest(m.req) as DevicesRequest } }; // answered as a failed request, like `files`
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
        if (typeof k !== 'string' || !KEY_SET.has(k)) return fail(`invalid key: ${typeof k === 'string' ? k.slice(0, 16) : typeof k}`);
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
  /** Auth session this socket was opened with. */
  sessionId: string;
  lastTouch: number;
  /** live ∪ preview of the client's latest subscribe. */
  panes: Set<string>;
  /** Subscribed panes whose latest screen was held back by a backed-up send buffer. */
  held: Set<string>;
  heldTimer?: NodeJS.Timeout;
  lastSeen: number;
  /** Aborted once the client is closed or signed out: stops its history captures and waits. */
  gone: AbortController;
  /** History requests run one at a time: the end of the line, and how many are in it. */
  historyTail: Promise<void>;
  historyCount: number;
  /** File requests being handled. */
  filesRunning: number;
  /** P19: got the device list, so it gets every change. */
  watchesDevices: boolean;
  /**
   * P20: it's a Mac that was allowed to show this one, under this name. It gets this Mac and nothing else: whoever
   * allowed us to show other Macs didn't allow it (F109).
   */
  linkedAs?: string;
  /** P16: this client is another Mac's server that shares its files over this socket. */
  hub?: { remote: RemoteHost; pending: Map<string, { resolve(v: unknown): void; reject(e: Error): void; timer: NodeJS.Timeout }> };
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

/**
 * JSON of a history reply, at most `maxBytes` of UTF-8. A bigger one loses its oldest lines rather than
 * failing: the client retries a failed history request with the same count, so an error would only repeat.
 * `truncated`: lines were already left out before this (a peer's reply).
 */
export function historyReplyJson(
  pane: string, seq: number, lines: string[], maxBytes = MAX_HISTORY_REPLY_BYTES, truncated = false,
): string {
  const reply = (l: string[], cut: boolean): string => JSON.stringify(
    { t: 'screen', pane, seq, lines: l, history: true, ...(cut ? { truncated: true } : {}) } satisfies ServerMsg,
  );
  const full = reply(lines, truncated);
  if (Buffer.byteLength(full) <= maxBytes) return full;
  // Keep the newest lines that fit: each costs its JSON string, plus a comma after the first.
  let size = Buffer.byteLength(reply([], true));
  let start = lines.length;
  for (; start > 0; start--) {
    const cost = Buffer.byteLength(JSON.stringify(lines[start - 1]!)) + (start < lines.length ? 1 : 0);
    if (size + cost > maxBytes) break;
    size += cost;
  }
  return reply(lines.slice(start), true);
}

export function attachWebSocket(server: Server, deps: ServerDeps, opts: WebSocketOptions = {}): WebSocketHandle {
  const { store, actions, auth, serverVersion, files, devices } = deps;
  const idleTimeoutMs = opts.idleTimeoutMs ?? 60_000;
  const sweepIntervalMs = opts.sweepIntervalMs ?? Math.min(10_000, idleTimeoutMs);
  const hardMaxBuffered = opts.maxBufferedBytes ?? HARD_MAX_BUFFERED_BYTES;
  const historyDrainMs = opts.historyDrainMs ?? HISTORY_DRAIN_MS;
  const hosts = deps.hosts ?? createHostPolicy({ bindHost: '127.0.0.1' });
  const wss = new WebSocketServer({
    noServer: true, maxPayload: MAX_PAYLOAD_BYTES,
    // Never the first one offered, which is ws's default: that could echo the key.
    handleProtocols: (offered) => (offered.has(WS_PROTOCOL) ? WS_PROTOCOL : false),
  });
  const clients = new Set<Client>();
  const features = [...(files ? [FEATURE_FILES] : []), ...(devices ? [FEATURE_DEVICES] : [])];

  function sendRaw(c: Client, json: string): void {
    if (c.ws.readyState !== WebSocket.OPEN) return;
    // A client that stopped reading would otherwise make us buffer replies without bound. Only the backlog
    // counts, not this message, so one big reply to a client that keeps reading doesn't trip it (F20).
    if (c.ws.bufferedAmount > hardMaxBuffered) {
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
    return {
      t: 'screen', pane: s.pane, seq: s.seq, lines: s.lines,
      ...(s.cursor ? { cursor: s.cursor } : {}), ...(s.truncated ? { truncated: true } : {}),
    };
  }

  /**
   * A client this far behind gets no more screens for now: they'd only pile up, and each one supersedes the
   * last. The pane is held instead, and its latest screen goes out once the backlog drains, even if the pane
   * never changes again. Returns the encoded screen, so a fan-out encodes it once.
   */
  function pushScreen(c: Client, s: ScreenSnapshot, json?: string): string | undefined {
    if (c.ws.bufferedAmount > MAX_BUFFERED_BYTES) {
      c.held.add(s.pane);
      c.heldTimer ??= setTimeout(() => flushHeld(c), HELD_RETRY_MS).unref();
      return json;
    }
    c.held.delete(s.pane);
    json ??= JSON.stringify(screenMsg(s));
    sendRaw(c, json);
    return json;
  }
  function flushHeld(c: Client): void {
    c.heldTimer = undefined;
    if (!clients.has(c)) return;
    for (const p of c.held) {
      const s = c.panes.has(p) ? store.getScreen(p) : undefined;
      if (s) pushScreen(c, s);
      else c.held.delete(p); // unsubscribed, or the pane is gone
    }
  }

  /**
   * Resolves once the backlog is small enough to add a history reply to. Rejects when the client is gone, and
   * drops one that doesn't drain in time. No sign of progress to go by: `bufferedAmount` only falls when a
   * whole frame has gone out.
   */
  function room(c: Client): Promise<void> {
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + historyDrainMs;
      const done = (ok: boolean): void => (ok ? resolve() : reject(new Error('cancelled')));
      const check = (): void => {
        if (c.gone.signal.aborted || c.ws.readyState !== WebSocket.OPEN) return done(false);
        if (c.ws.bufferedAmount <= MAX_BUFFERED_BYTES) return done(true);
        if (Date.now() >= deadline) {
          console.warn('[claudetrol] dropping a WebSocket client that stopped reading (a history reply waited too long)');
          c.ws.terminate();
          return done(false);
        }
        setTimeout(check, HELD_RETRY_MS).unref();
      };
      check();
    });
  }

  /** One history request: capture, then the reply and its ack in the same tick. */
  async function sendHistory(c: Client, id: string, pane: string, lines: number): Promise<void> {
    if (c.gone.signal.aborted) return;
    // Wait before capturing, so nothing is held meanwhile. With room, the capture is queued on the pane at once.
    if (c.ws.bufferedAmount > MAX_BUFFERED_BYTES) await room(c);
    const cap = await actions.history(pane, lines, c.gone.signal);
    // Encoding a big reply is costly: skip it for a client that's already gone.
    if (c.gone.signal.aborted || c.ws.readyState !== WebSocket.OPEN) return;
    const json = historyReplyJson(pane, store.getScreen(pane)?.seq ?? 0, cap.lines, MAX_HISTORY_REPLY_BYTES, cap.truncated);
    // Screens may have gone out during the capture.
    if (c.ws.bufferedAmount > MAX_BUFFERED_BYTES) await room(c);
    sendRaw(c, json);
    ack(c, { id, ok: true });
  }

  /**
   * One at a time per client (F20): replies built back to back would pile up past the drop limit on a slow link.
   * A reply only goes out at 4 MiB of backlog or less, so with its 8 MiB it stays under 16.
   */
  function queueHistory(c: Client, id: string, pane: string, lines: number): void {
    if (c.historyCount >= MAX_QUEUE_DEPTH) return ack(c, { id, ok: false, error: 'busy' });
    const run = (): Promise<void> => sendHistory(c, id, pane, lines)
      .catch((err: unknown) => ack(c, { id, ok: false, error: errorMessage(err) }))
      .catch(() => {}) // the next in line must run whatever happens here
      .finally(() => { c.historyCount--; });
    c.historyTail = c.historyCount++ ? c.historyTail.then(run) : run();
  }

  // ----- what a linked Mac may see (F109) -----
  /** `air:%3`, `air:<transfer>`: another Mac's, passed on by this one. */
  const isElsewhere = (id: string): boolean => id.includes(':');
  const visible = (c: Client, id: string): boolean => c.linkedAs === undefined || !isElsewhere(id);
  function panesFor(c: Client, panes: PaneInfo[]): { panes: PaneInfo[]; hosts?: HostInfo[] } {
    if (c.linkedAs !== undefined) return { panes: panes.filter((p) => !isElsewhere(p.id)) };
    const hosts = store.getHosts?.();
    return { panes, ...(hosts ? { hosts } : {}) };
  }
  function transfersFor(c: Client, m: TransfersMsg): TransfersMsg {
    if (c.linkedAs === undefined) return m;
    // One that this Mac runs with a third one names that Mac and its files.
    const theirs = (end: string): boolean => end === m.self || end === c.hub?.remote.name;
    return {
      ...m, transfers: m.transfers.filter((t) => !isElsewhere(t.id) && (t.by === 'nearby' || (theirs(t.from) && theirs(t.to)))),
      requests: m.requests.filter((r) => !isElsewhere(r.id)),
    };
  }
  /** To every client, encoded once for all phones. */
  function broadcast(build: (c: Client) => ServerMsg): void {
    let json: string | undefined;
    for (const c of clients) sendRaw(c, c.linkedAs !== undefined ? JSON.stringify(build(c)) : json ??= JSON.stringify(build(c)));
  }
  /** What the server of another Mac asks for: this Mac's files, and its own share of the transfers. */
  function linkedMayAsk(req: FilesRequest | HostRequest): boolean {
    if (req.op.startsWith('host.')) return true;
    return (req.op === 'cancel' && !isElsewhere(req.transfer)) || (req.op === 'answer' && !isElsewhere(req.request));
  }

  // ----- store fan-out -----
  const onPanes = (panes: PaneInfo[]): void => broadcast((c) => ({ t: 'panes', ...panesFor(c, panes) }));
  const onScreen = (s: ScreenSnapshot): void => {
    let json: string | undefined;
    for (const c of clients) {
      if (c.panes.has(s.pane)) json = pushScreen(c, s, json);
    }
  };
  const onEvent = (e: PaneEvent): void => {
    const msg: ServerMsg = { t: 'event', pane: e.pane, kind: e.kind, at: e.at, ...(e.message !== undefined ? { message: e.message } : {}) };
    const json = JSON.stringify(msg);
    for (const c of clients) if (visible(c, e.pane)) sendRaw(c, json);
  };
  store.on('panes', onPanes);
  store.on('screen', onScreen);
  store.on('event', onEvent);

  // ----- files (P16) -----
  const onTransfers = (msg: TransfersMsg): void => broadcast((c) => transfersFor(c, msg));
  files?.on('transfers', onTransfers);

  async function handleFiles(c: Client, id: string, req: FilesRequest | HostRequest | undefined): Promise<void> {
    const reply = (r: Omit<FilesReplyMsg, 't' | 'id'>): void => send(c, { t: 'filesReply', id, ...r });
    if (!files) return reply({ ok: false, code: 'off', error: 'file sharing is off: run "npm run files -- enable" on that Mac and restart Claudetrol' });
    if (!req) return reply({ ok: false, code: 'bad_request', error: 'invalid request' });
    if (c.linkedAs !== undefined && !linkedMayAsk(req)) return reply({ ok: false, code: 'denied', error: 'not allowed' });
    if (c.filesRunning >= MAX_FILES_REQUESTS) return reply({ ok: false, code: 'failed', error: 'busy' });
    c.filesRunning++;
    try {
      const result = req.op.startsWith('host.') ? await files.handleHost(req as HostRequest) : await files.handle(req as FilesRequest);
      reply({ ok: true, result });
    } catch (err) {
      reply({ ok: false, ...describeError(err) });
    } finally {
      c.filesRunning--;
    }
  }

  /** The other end of this socket is a hub that lets us read its files: requests to it go back over the socket. */
  function acceptOffer(c: Client, rawName: string): void {
    const name = rawName.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+/, '').slice(0, 32);
    if (!files || c.hub || !PEER_NAME_RE.test(name)) return;
    const pending: NonNullable<Client['hub']>['pending'] = new Map();
    const remote: RemoteHost = {
      name,
      device: () => ({ status: 'online', readOnly: true }),
      call: (req) => new Promise((resolve, reject) => {
        const id = randomUUID();
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new FilesError('offline', `${name} did not answer`));
        }, FILES_CALL_MS).unref();
        pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
        send(c, { t: 'filesCall', id, req });
      }),
    };
    c.hub = { remote, pending };
    files.addRemote(remote);
  }
  function onResult(c: Client, msg: FilesResultMsg): void {
    const p = c.hub?.pending.get(msg.id);
    if (!p) return;
    clearTimeout(p.timer);
    c.hub!.pending.delete(msg.id);
    if (msg.ok === true) p.resolve(msg.result);
    else p.reject(remoteError(msg.code, msg.error));
  }

  // ----- devices (P19) -----
  async function handleDevices(c: Client, id: string, req: DevicesRequest | undefined): Promise<void> {
    const reply = (r: Omit<DevicesReplyMsg, 't' | 'id'>): void => send(c, { t: 'devicesReply', id, ...r });
    if (!devices || !req) return reply({ ok: false, error: devices ? 'invalid request' : 'not available on this server' });
    let result: unknown;
    try {
      result = await devices.handle(c, req);
    } catch (err) {
      return reply({ ok: false, error: errorMessage(err) });
    }
    if (req.op === 'list') c.watchesDevices = true; // not before it was allowed (F110)
    if (clients.has(c)) reply({ ok: true, result }); // a client may sign itself out
  }
  const offDevices = devices?.onChange(() => {
    for (const c of clients) if (c.watchesDevices) send(c, { t: 'deviceList', ...devices.list(c.sessionId) });
  });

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
    // all is "not signed in", not an attempt, so it isn't counted. Only an accepted upgrade counts as use
    // of the session, so refused ones can't keep it alive (F21).
    const sessionId = auth.peekSession(req.headers.cookie, req.headers.host, keyFromProtocols(req));
    if (sessionId === undefined) {
      // A live session's cookie without its key, or from another port's sign-in, isn't a guess (F18, F21).
      if (!auth.hasCookie(req.headers.cookie) || auth.holdsLiveSession(req.headers.cookie)) return rejectUpgrade(socket, 401);
      const ip = auth.clientIp(req.headers, req.socket.remoteAddress);
      if (auth.isRateLimited(ip)) return rejectUpgrade(socket, 429);
      auth.recordFailure(ip);
      return rejectUpgrade(socket, 401);
    }
    if (!originAllowed(req.headers.origin, req.headers.host, requestIsSecure(req))) return rejectUpgrade(socket, 403);
    if (!auth.touchSession(sessionId)) return rejectUpgrade(socket, 401);
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, sessionId));
  };
  server.on('upgrade', onUpgrade);

  // ----- per connection -----
  function onConnection(ws: WebSocket, sessionId: string): void {
    const linkedAs = auth.linkedAs(sessionId);
    const c: Client = {
      ...(linkedAs !== undefined ? { linkedAs } : {}),
      id: randomUUID(), ws, sessionId, lastTouch: Date.now(), panes: new Set(), held: new Set(), lastSeen: Date.now(),
      filesRunning: 0, watchesDevices: false, gone: new AbortController(), historyTail: Promise.resolve(), historyCount: 0,
    };
    clients.add(c);
    devices?.opened(sessionId);
    ws.on('error', () => { /* 'close' follows; nothing to do */ });
    ws.on('close', () => forget(c));
    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (!clients.has(c)) return; // signed out: the socket is closing, ignore anything still in flight
      c.lastSeen = Date.now();
      if (c.lastSeen - c.lastTouch >= SESSION_TOUCH_MS) {
        c.lastTouch = c.lastSeen;
        if (!auth.touchSession(c.sessionId)) return closeSignedOut(c);
      }
      if (isBinary) return send(c, { t: 'error', message: 'binary messages are not supported' });
      const buf = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
      try {
        handleMessage(c, buf.toString('utf8'));
      } catch (err) {
        // F60: a message that trips us up must not end the server.
        console.warn(`[claudetrol] ignored a bad WebSocket message: ${errorMessage(err)}`);
      }
    });
    send(c, { t: 'hello', protocol: PROTOCOL_VERSION, serverVersion, ...panesFor(c, store.getPanes()), ...(features.length ? { features } : {}) });
    if (files) send(c, transfersFor(c, files.snapshot()));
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
    if (msg.t === 'files') return void handleFiles(c, msg.id, msg.req);
    if (msg.t === 'devices') return void handleDevices(c, msg.id, msg.req);
    if (msg.t === 'filesOffer') return acceptOffer(c, c.linkedAs ?? msg.name); // not under the name of another Mac (F113)
    if (msg.t === 'filesResult') return onResult(c, msg);
    if (msg.t === 'subscribe') {
      const live = msg.live.filter((p) => visible(c, p));
      const preview = msg.preview.filter((p) => visible(c, p));
      const next = new Set([...live, ...preview]);
      const added = [...next].filter((p) => !c.panes.has(p));
      c.panes = next;
      for (const p of c.held) if (!next.has(p)) c.held.delete(p);
      store.setInterest(c.id, live, preview);
      // Held back like any other push, so a burst of big screens can't bury a client that is reading (F13).
      for (const p of added) {
        const s = store.getScreen(p);
        if (s) pushScreen(c, s);
      }
      return;
    }

    const { id, pane } = msg;
    if (!visible(c, pane) || !store.hasPane(pane)) return ack(c, { id, ok: false, error: 'unknown pane' });
    // Actions are invoked synchronously here so per-pane ordering follows message order. A history request behind
    // another of this client's is the exception: it only changes what that capture shows.
    if (msg.t === 'history') return queueHistory(c, id, pane, msg.lines);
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
  /** Stops tracking a client that closed or signed out, and anything held back for it. */
  function forget(c: Client): void {
    if (clients.delete(c)) devices?.closed(c);
    c.gone.abort();
    store.removeClient(c.id);
    c.held.clear();
    clearTimeout(c.heldTimer);
    if (c.hub) {
      files?.removeRemote(c.hub.remote);
      for (const p of c.hub.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new FilesError('offline', `${c.hub.remote.name} is offline`));
      }
      c.hub.pending.clear();
    }
  }
  function closeSignedOut(c: Client): void {
    forget(c);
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
      offDevices?.();
      server.off('upgrade', onUpgrade);
      store.off('panes', onPanes);
      store.off('screen', onScreen);
      store.off('event', onEvent);
      files?.off('transfers', onTransfers);
      for (const c of [...clients]) {
        c.ws.terminate();
        forget(c);
      }
      wss.close();
    },
  };
}
