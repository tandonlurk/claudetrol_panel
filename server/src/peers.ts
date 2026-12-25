// A peer (P15): another Mac running its own Claudetrol server. This server signs in to it with its token, opens
// its /ws like a phone would, and mirrors its panes and screens. Actions go back over the same socket.
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { WebSocket, type RawData } from 'ws';
import { MAX_INPUT_BYTES, WS_PATH } from '@claudetrol/shared';
import { FEATURE_FILES } from '@claudetrol/shared';
import type {
  ClientMsg, FilesRequest, HostInfo, HostRequest, Key, PaneInfo, ServerMsg, SettableMode, TransfersMsg,
} from '@claudetrol/shared';
import type { PeerConfig } from './config';
import { describeError, FilesError } from './files/errors';
import { parseHostRequest } from './files/parse';
import type { Capture, PaneId, ScreenSnapshot, SetModeResult } from './types';

const PING_MS = 20_000;
/** A peer that has sent nothing (not even a pong) for this long is treated as gone. */
const SILENT_MS = 50_000;
const REQUEST_TIMEOUT_MS = 20_000;
const AUTH_TIMEOUT_MS = 10_000;
const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const BACKOFF_MS = [1000, 2000, 5000, 10_000, 30_000];
/** After a refused token or a 429, don't hammer: the peer counts each wrong try against this Mac's address. */
const REFUSED_RETRY_MS = 60_000;
/** File requests from the peer handled at once. */
const MAX_SERVING = 8;
const PEER_PANE_RE = /^%\d{1,10}$/;

export type PeerStatus = HostInfo['status'];

export interface PeerLink extends EventEmitter {
  readonly name: string;
  status(): { status: PeerStatus; error?: string };
  /** The peer's panes as it reported them, with its own ids (`%3`). Kept while it is offline. */
  getPanes(): PaneInfo[];
  getScreen(pane: PaneId): ScreenSnapshot | undefined;
  /** What this server wants pushed from the peer: the union of every phone's interest. */
  setInterest(live: PaneId[], preview: PaneId[]): void;
  input(pane: PaneId, text: string, submit: boolean): Promise<void>;
  keys(pane: PaneId, keys: Key[]): Promise<void>;
  setMode(pane: PaneId, mode: SettableMode): Promise<SetModeResult>;
  history(pane: PaneId, lines: number): Promise<Capture>;
  /** P16: file sharing is on there. */
  hasFiles(): boolean;
  files(req: FilesRequest | HostRequest): Promise<unknown>;
  /** Its latest transfer list, while online. Emits 'transfers' when it changes. */
  transfers(): TransfersMsg | undefined;
  /** Answers the peer's own file requests, if peers.json says `share` for it. `self`: this Mac's name. */
  serveFiles(self: string, handler: (req: HostRequest) => Promise<unknown>): void;
  start(): void;
  stop(): void;
  // events: 'panes' (), 'screen' (ScreenSnapshot), 'event' ({pane, kind, message?, at}), 'status' ()
}

export interface PeerLinkOptions {
  /** Re-read at every connection attempt, so editing peers.json (a new address) needs no restart. */
  config: () => PeerConfig | undefined;
  /** Test hook: how long to wait before retrying. */
  retryMs?: (attempt: number) => number;
  log?: (msg: string) => void;
}

interface Pending {
  resolve: (ack: Extract<ServerMsg, { t: 'ack' }>) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  /** History requests: the lines that arrive just before the ack. */
  history?: { pane: PaneId; lines?: string[] };
}

function describe(err: unknown): string {
  const e = err as { code?: string; cause?: { code?: string }; message?: string };
  const code = e?.cause?.code ?? e?.code;
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'address not found';
  if (code === 'ECONNREFUSED') return 'connection refused (is it running, with --host 0.0.0.0?)';
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return 'unreachable';
  if (code === 'ETIMEDOUT' || (err instanceof Error && err.name === 'TimeoutError')) return 'timed out';
  return err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120);
}

/** Everything the peer sends is data: keep only well-formed panes, with ids this server can namespace. */
export function cleanPeerPanes(v: unknown): PaneInfo[] {
  if (!Array.isArray(v)) return [];
  const out: PaneInfo[] = [];
  for (const p of v) {
    const o = p as Partial<PaneInfo> | null;
    if (!o || typeof o !== 'object' || typeof o.id !== 'string' || !PEER_PANE_RE.test(o.id)) continue; // also drops a peer's own peers' panes
    if (typeof o.kind !== 'string' || typeof o.cols !== 'number' || typeof o.rows !== 'number') continue;
    const { host: _host, ...rest } = o as PaneInfo;
    out.push(rest);
  }
  return out;
}

export function createPeerLink(opts: PeerLinkOptions): PeerLink {
  const first = opts.config();
  const name = first?.name ?? '';
  const log = opts.log ?? ((m: string) => console.log(`[claudetrol] ${m}`));
  const retryMs = opts.retryMs ?? ((n: number) => BACKOFF_MS[Math.min(n, BACKOFF_MS.length - 1)]!);
  const ee = new EventEmitter() as PeerLink;

  let stopped = false;
  let state: { status: PeerStatus; error?: string } = { status: 'connecting' };
  let panes: PaneInfo[] = [];
  const screens = new Map<PaneId, ScreenSnapshot>();
  const seqs = new Map<PaneId, number>();
  let interest = { live: [] as PaneId[], preview: [] as PaneId[] };
  let ws: WebSocket | undefined;
  let attempt = 0;
  let retryTimer: NodeJS.Timeout | undefined;
  let pingTimer: NodeJS.Timeout | undefined;
  let lastSeen = 0;
  let abort: AbortController | undefined;
  const pending = new Map<string, Pending>();
  // ----- files (P16) -----
  let features: string[] = [];
  let transfers: TransfersMsg | undefined;
  let serve: { self: string; handler: (req: HostRequest) => Promise<unknown> } | undefined;
  let serving = 0;
  const filesPending = new Map<string, { resolve(v: unknown): void; reject(e: Error): void; timer: NodeJS.Timeout }>();

  /** Re-read each time, so `peer share <name> off` works without a restart. */
  const shares = (): boolean => serve !== undefined && opts.config()?.share === true;

  function files(req: FilesRequest | HostRequest): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!ws || ws.readyState !== WebSocket.OPEN || state.status !== 'online') return reject(new FilesError('offline', `${name} is offline`));
      const id = randomUUID();
      const timer = setTimeout(() => {
        filesPending.delete(id);
        reject(new FilesError('offline', `${name} did not answer`));
      }, REQUEST_TIMEOUT_MS).unref();
      filesPending.set(id, { resolve, reject, timer });
      sendRaw({ t: 'files', id, req });
    });
  }

  async function answerCall(id: string, raw: unknown): Promise<void> {
    if (serving >= MAX_SERVING) return void sendRaw({ t: 'filesResult', id, ok: false, code: 'failed', error: 'busy' });
    serving++;
    try {
      const req = parseHostRequest(raw);
      if (!shares()) throw new FilesError('denied', 'files are not shared with this Mac');
      if (!req) throw new FilesError('bad_request', 'invalid request');
      sendRaw({ t: 'filesResult', id, ok: true, result: await serve!.handler(req) });
    } catch (err) {
      sendRaw({ t: 'filesResult', id, ok: false, ...describeError(err) });
    } finally {
      serving--;
    }
  }

  function setStatus(status: PeerStatus, error?: string): void {
    if (state.status === status && state.error === error) return;
    if (status === 'online' && state.status !== 'online') log(`peer ${name}: connected`);
    else if (state.status === 'online' && status !== 'online') log(`peer ${name}: ${status}${error ? ` (${error})` : ''}`);
    state = error === undefined ? { status } : { status, error };
    ee.emit('status');
  }

  function failAll(why: string): void {
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      pending.delete(id);
      p.reject(new Error(why));
    }
    for (const [id, p] of filesPending) {
      clearTimeout(p.timer);
      filesPending.delete(id);
      p.reject(new FilesError('offline', why));
    }
    transfers = undefined;
  }

  function schedule(ms: number): void {
    if (stopped) return;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => void connect(), ms);
    retryTimer.unref();
  }

  function dropped(error: string, refused = false): void {
    clearInterval(pingTimer);
    ws = undefined;
    failAll(`${name} is not connected`);
    if (stopped) return;
    // Keep the last pane list: a phone looking at one of these panes shouldn't lose it to a wifi blip.
    setStatus(refused ? 'unauthorized' : 'offline', error);
    schedule(refused ? REFUSED_RETRY_MS : retryMs(attempt++));
  }

  /** `GET /auth?token=`: the peer answers 303 with the session cookie. */
  async function signIn(cfg: PeerConfig): Promise<string> {
    abort = new AbortController();
    const t = setTimeout(() => abort?.abort(), AUTH_TIMEOUT_MS);
    try {
      const res = await fetch(`${cfg.url}/auth?token=${encodeURIComponent(cfg.token)}`, {
        redirect: 'manual', signal: abort.signal,
      });
      if (res.status === 429) throw Object.assign(new Error('too many attempts, backing off'), { refused: true });
      if (res.status === 421) throw new Error('refused our Host header (use the Mac\'s .local name or IP, and --host 0.0.0.0)');
      if (res.status === 401) throw Object.assign(new Error('token refused'), { refused: true });
      const cookie = res.headers.getSetCookie().map((c) => c.split(';')[0]!).find((c) => c.startsWith('ct_auth='));
      if (!cookie) throw new Error(`sign-in answered ${res.status} without a session`);
      return cookie;
    } finally {
      clearTimeout(t);
    }
  }

  async function connect(): Promise<void> {
    if (stopped) return;
    const cfg = opts.config();
    if (!cfg) return dropped('removed from peers.json');
    let cookie: string;
    try {
      cookie = await signIn(cfg);
    } catch (err) {
      return dropped(describe(err), (err as { refused?: boolean }).refused === true);
    }
    if (stopped) return;
    const url = new URL(cfg.url);
    const sock = new WebSocket(`${url.protocol === 'https:' ? 'wss' : 'ws'}://${url.host}${WS_PATH}`, {
      headers: { Cookie: cookie, Origin: url.origin },
      maxPayload: MAX_PAYLOAD_BYTES,
      handshakeTimeout: AUTH_TIMEOUT_MS,
    });
    ws = sock;
    let closed = false;
    const closeOnce = (error: string, refused = false): void => {
      if (closed) return;
      closed = true;
      if (ws === sock) dropped(error, refused);
    };
    sock.on('open', () => {
      lastSeen = Date.now();
      clearInterval(pingTimer);
      pingTimer = setInterval(() => {
        if (Date.now() - lastSeen > SILENT_MS) return void sock.terminate();
        sendRaw({ t: 'ping' });
      }, PING_MS);
      pingTimer.unref();
    });
    sock.on('message', (data: RawData, isBinary: boolean) => {
      lastSeen = Date.now();
      if (isBinary) return;
      const buf = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
      let msg: ServerMsg;
      try {
        msg = JSON.parse(buf.toString('utf8')) as ServerMsg;
      } catch {
        return;
      }
      handle(msg);
    });
    sock.on('unexpected-response', (_req, res) => {
      closeOnce(res.statusCode === 401 ? 'session refused' : `upgrade answered ${res.statusCode}`, res.statusCode === 401 || res.statusCode === 429);
      res.resume();
    });
    sock.on('error', (err) => closeOnce(describe(err)));
    sock.on('close', (code) => closeOnce(code === 4401 ? 'signed out by the peer' : 'connection closed'));
  }

  function sendRaw(msg: ClientMsg): boolean {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(msg));
    return true;
  }

  function sendInterest(): void {
    sendRaw({ t: 'subscribe', live: interest.live, preview: interest.preview });
  }

  function handle(msg: ServerMsg): void {
    switch (msg.t) {
      case 'hello': {
        attempt = 0;
        panes = cleanPeerPanes(msg.panes);
        features = Array.isArray(msg.features) ? msg.features.filter((f) => typeof f === 'string') : [];
        setStatus('online');
        if (features.includes(FEATURE_FILES) && shares()) sendRaw({ t: 'filesOffer', name: serve!.self });
        sendInterest();
        ee.emit('panes');
        return;
      }
      case 'panes':
        panes = cleanPeerPanes(msg.panes);
        for (const id of [...screens.keys()]) if (!panes.some((p) => p.id === id)) screens.delete(id);
        ee.emit('panes');
        return;
      case 'screen': {
        if (typeof msg.pane !== 'string' || !PEER_PANE_RE.test(msg.pane) || !Array.isArray(msg.lines)) return;
        if (msg.history) {
          for (const p of pending.values()) {
            if (p.history?.pane === msg.pane && !p.history.lines) { p.history.lines = msg.lines; break; }
          }
          return;
        }
        // This server numbers the screens itself, so a peer that restarted (its seq starts over) can't look stale.
        const seq = (seqs.get(msg.pane) ?? 0) + 1;
        seqs.set(msg.pane, seq);
        const snap: ScreenSnapshot = { pane: msg.pane, seq, lines: msg.lines, ...(msg.cursor ? { cursor: msg.cursor } : {}) };
        screens.set(msg.pane, snap);
        ee.emit('screen', snap);
        return;
      }
      case 'event':
        if (typeof msg.pane === 'string' && PEER_PANE_RE.test(msg.pane)) {
          ee.emit('event', { pane: msg.pane, kind: msg.kind, at: msg.at, ...(msg.message !== undefined ? { message: msg.message } : {}) });
        }
        return;
      case 'ack': {
        const p = pending.get(msg.id);
        if (!p) return;
        clearTimeout(p.timer);
        pending.delete(msg.id);
        p.resolve(msg);
        return;
      }
      case 'filesReply': {
        const p = filesPending.get(msg.id);
        if (!p) return;
        clearTimeout(p.timer);
        filesPending.delete(msg.id);
        if (msg.ok) p.resolve(msg.result);
        else p.reject(new FilesError(msg.code ?? 'failed', String(msg.error ?? 'failed').slice(0, 500)));
        return;
      }
      case 'transfers':
        if (typeof msg.self !== 'string' || !Array.isArray(msg.transfers) || !Array.isArray(msg.requests)) return;
        transfers = {
          ...msg,
          transfers: msg.transfers.filter((t) => typeof t?.id === 'string'),
          requests: msg.requests.filter((r) => typeof r?.id === 'string'),
        };
        ee.emit('transfers');
        return;
      case 'filesCall':
        if (typeof msg.id === 'string') void answerCall(msg.id, msg.req);
        return;
      default:
    }
  }

  function request(build: (id: string) => ClientMsg, history?: Pending['history']): Promise<Extract<ServerMsg, { t: 'ack' }> & { lines?: string[] }> {
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      if (!ws || ws.readyState !== WebSocket.OPEN || state.status !== 'online') {
        return reject(new Error(`${name} is ${state.status === 'unauthorized' ? 'refusing our token' : 'offline'}`));
      }
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${name} did not answer`));
      }, REQUEST_TIMEOUT_MS);
      timer.unref();
      const entry: Pending = {
        resolve: (ack) => resolve({ ...ack, ...(entry.history?.lines ? { lines: entry.history.lines } : {}) }),
        reject, timer, history,
      };
      pending.set(id, entry);
      sendRaw(build(id));
    });
  }

  function check(ack: Extract<ServerMsg, { t: 'ack' }>): void {
    if (!ack.ok) throw new Error(ack.error ?? 'failed');
  }

  Object.assign(ee, {
    name,
    status: () => state,
    getPanes: () => panes,
    getScreen: (pane: PaneId) => screens.get(pane),
    setInterest(live: PaneId[], preview: PaneId[]) {
      const l = live.filter((p) => PEER_PANE_RE.test(p));
      const pr = preview.filter((p) => PEER_PANE_RE.test(p) && !l.includes(p));
      if (JSON.stringify([l, pr]) === JSON.stringify([interest.live, interest.preview])) return;
      interest = { live: l, preview: pr };
      sendInterest();
    },
    async input(pane: PaneId, text: string, submit: boolean) {
      if (Buffer.byteLength(text, 'utf8') > MAX_INPUT_BYTES) throw new Error('text too long');
      check(await request((id) => ({ t: 'input', id, pane, text, submit })));
    },
    async keys(pane: PaneId, keys: Key[]) {
      check(await request((id) => ({ t: 'keys', id, pane, keys })));
    },
    async setMode(pane: PaneId, mode: SettableMode): Promise<SetModeResult> {
      const ack = await request((id) => ({ t: 'setMode', id, pane, mode }));
      return { ok: ack.ok, mode: ack.mode ?? 'unknown', ...(ack.error !== undefined ? { error: ack.error } : {}) };
    },
    async history(pane: PaneId, lines: number): Promise<Capture> {
      const ack = await request((id) => ({ t: 'history', id, pane, lines }), { pane });
      check(ack);
      return { lines: ack.lines ?? [] };
    },
    hasFiles: () => features.includes(FEATURE_FILES),
    files,
    transfers: () => transfers,
    serveFiles(self: string, handler: (req: HostRequest) => Promise<unknown>) { serve = { self, handler }; },
    start() {
      stopped = false;
      void connect();
    },
    stop() {
      stopped = true;
      clearTimeout(retryTimer);
      clearInterval(pingTimer);
      abort?.abort();
      failAll('server stopping');
      ws?.terminate();
      ws = undefined;
    },
  });
  return ee;
}
