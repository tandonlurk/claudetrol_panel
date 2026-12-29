// A peer (P15): another Mac running its own Claudetrol server. This server signs in to it with its token, or over
// the link made by adding it in the app (P20), opens its /ws like a phone would, and mirrors its panes and screens. Actions go back over the same socket.
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { WebSocket, type RawData } from 'ws';
import { MAX_INPUT_BYTES, WS_PATH } from '@claudetrol/shared';
import { FEATURE_FILES } from '@claudetrol/shared';
import type {
  ClientMsg, FilesErrorCode, FilesRequest, HostInfo, HostRequest, IncomingRequest, Key, PaneInfo, ServerMsg, SettableMode,
  Transfer, TransfersMsg,
} from '@claudetrol/shared';
import type { PeerConfig } from './config';
import { WS_KEY_PREFIX, WS_PROTOCOL } from './request';
import { describeError, FilesError } from './files/errors';
import { cleanText } from './files/localsend/protocol';
import { CLOCK_ERROR } from './link/messages';
import type { LinkService } from './link/types';
import { capSaved, parseHostRequest } from './files/parse';
import { capScreen } from './poller';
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
/** More scrollback lines than a history reply can have. */
const MAX_PEER_LINES = 20_000;
const MAX_PEER_PANES = 1000;
const ERROR_CODES: ReadonlySet<unknown> = new Set<FilesErrorCode>([
  'off', 'not_found', 'denied', 'no_space', 'offline', 'unsupported', 'too_many', 'bad_request', 'failed',
]);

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
  /** Aborting `signal` rejects at once; the protocol has no cancel, so the peer still answers. */
  history(pane: PaneId, lines: number, signal?: AbortSignal): Promise<Capture>;
  /** P16: file sharing is on there. */
  hasFiles(): boolean;
  files(req: FilesRequest | HostRequest): Promise<unknown>;
  /** Its latest transfer list, while online. Emits 'transfers' when it changes. */
  transfers(): TransfersMsg | undefined;
  /** Answers the peer's own file requests, if peers.json says `share` for it. `self`: this Mac's name. */
  serveFiles(self: string, handler: (req: HostRequest) => Promise<unknown>): void;
  start(): void;
  /** Connects now, with a freshly read config: its address changed. Does nothing after stop(). */
  reconnect(): void;
  stop(): void;
  // events, 'panes' and 'transfers' only when they changed: 'panes' (), 'transfers' (), 'screen' (ScreenSnapshot), 'event' ({pane, kind, message?, at}), 'status' ()
}

export interface PeerLinkOptions {
  /** Re-read at every connection attempt, so editing peers.json (a new address) needs no restart. */
  config: () => PeerConfig | undefined;
  /** Signs in to a Mac that was added in the app, whose entry has a link id and key instead of a token (P20). */
  signIn?: LinkService['signIn'];
  /** Test hook: how long to wait before retrying. */
  retryMs?: (attempt: number) => number;
  log?: (msg: string) => void;
}

interface Pending {
  resolve: (ack: Extract<ServerMsg, { t: 'ack' }>) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  /** History requests: the lines that arrive just before the ack. */
  history?: { pane: PaneId; lines?: string[]; truncated?: boolean };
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

// A Mac added in the app is reached through its tunnel, and nobody set up its address by hand: what to do about a
// failure is another matter there, and it's shown in the app.
const MOVED = 'Its address changed while you were apart. Put both Macs on the same network once.';
const UNLINKED = 'It no longer has this Mac on its list. Add it again.';

function describeLinked(err: unknown, refused: boolean): string {
  const e = err as { code?: string; name?: string; cause?: { code?: string }; message?: string };
  const code = e?.cause?.code ?? e?.code;
  if (e?.message === CLOCK_ERROR) return CLOCK_ERROR;
  if (refused) return /^too many/i.test(e?.message ?? '') ? 'It’s getting too many sign-in attempts. Trying again in a minute.' : UNLINKED;
  if (code === 'EAI_AGAIN' || code === 'ENETUNREACH' || code === 'ENETDOWN') return 'This Mac can’t reach the internet.';
  if (code === 'ETIMEDOUT' || e?.name === 'TimeoutError' || e?.name === 'AbortError') return 'It didn’t answer in time.';
  return MOVED; // no such host, nobody there, Cloudflare's 502 or 530, or someone who can't prove to be that Mac
}

// Everything the peer sends is data (F60): each object is rebuilt field by field, so a wrong type or a deeply
// nested extra can't reach a `JSON.stringify`, a sort or a string conversion later. Unknown fields are dropped.
type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw | undefined => (typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Raw : undefined);
const str = (v: unknown, max: number): string | undefined => (typeof v === 'string' ? v.slice(0, max) : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const count = (v: unknown): number => Math.max(0, num(v) ?? 0);
/** An id is kept whole or not at all. */
const isId = (v: unknown): v is string => typeof v === 'string' && v !== '' && v.length <= 200;
const lines = (v: unknown[]): string[] => v.slice(-MAX_PEER_LINES).map((l) => (typeof l === 'string' ? l : ''));
const each = <T>(v: unknown[], clean: (o: Raw) => T | undefined): T[] => v.flatMap((x) => {
  const o = obj(x);
  const y = o && clean(o);
  return y ? [y] : [];
});
/** Drops the keys that have no value. */
const defined = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

/** A file error another Mac sent: `code` and `error` may be anything. */
export function remoteError(code: unknown, error: unknown): FilesError {
  return new FilesError(ERROR_CODES.has(code) ? code as FilesErrorCode : 'failed',
    (typeof error === 'string' && cleanText(error, 500)) || 'failed');
}

function cleanClaude(v: unknown): PaneInfo['claude'] {
  const c = obj(v);
  if (!c) return undefined;
  const alert = obj(c.alert);
  const kind = str(alert?.kind, 32);
  const text = str(alert?.text, 200);
  return defined({
    state: (str(c.state, 32) ?? 'unknown') as NonNullable<PaneInfo['claude']>['state'],
    mode: (str(c.mode, 32) ?? 'unknown') as NonNullable<PaneInfo['claude']>['mode'],
    alert: kind !== undefined && text !== undefined ? { kind: kind as 'limit', text } : undefined,
    sessionId: str(c.sessionId, 200),
    lastEventAt: num(c.lastEventAt),
  });
}

/** Only well-formed panes, with ids this server can namespace. */
export function cleanPeerPanes(v: unknown): PaneInfo[] {
  if (!Array.isArray(v)) return [];
  return each(v.slice(0, MAX_PEER_PANES), (o): PaneInfo | undefined => {
    if (typeof o.id !== 'string' || !PEER_PANE_RE.test(o.id)) return undefined; // also drops a peer's own peers' panes
    const cols = num(o.cols);
    const rows = num(o.rows);
    if (typeof o.kind !== 'string' || cols === undefined || rows === undefined) return undefined;
    return defined({
      id: o.id, kind: o.kind.slice(0, 16) as PaneInfo['kind'],
      cols: Math.min(10_000, Math.max(0, cols)), rows: Math.min(10_000, Math.max(0, rows)),
      target: str(o.target, 200) ?? '', session: str(o.session, 200) ?? '', window: count(o.window), index: count(o.index),
      title: str(o.title, 500) ?? '', cwd: str(o.cwd, 4096) ?? '', command: str(o.command, 200) ?? '',
      active: o.active === true,
      left: num(o.left), top: num(o.top),
      windowActive: typeof o.windowActive === 'boolean' ? o.windowActive : undefined,
      claude: cleanClaude(o.claude),
      agent: str(o.agent, 16) as PaneInfo['agent'],
      busy: typeof o.busy === 'boolean' ? o.busy : undefined,
    });
  });
}

function cleanTransfer(o: Raw): Transfer | undefined {
  const startedAt = num(o.startedAt);
  if (!isId(o.id) || typeof o.state !== 'string' || startedAt === undefined) return undefined;
  return defined({
    id: o.id, from: str(o.from, 200) ?? '', to: str(o.to, 200) ?? '', title: cleanText(str(o.title, 500) ?? '', 200) || 'files',
    files: count(o.files), bytes: count(o.bytes), done: count(o.done),
    state: o.state.slice(0, 16) as Transfer['state'],
    error: typeof o.error === 'string' ? cleanText(o.error, 500) : undefined,
    by: (str(o.by, 16) ?? 'panel') as Transfer['by'],
    startedAt, endedAt: num(o.endedAt),
    saved: Array.isArray(o.saved) ? capSaved(o.saved.filter((p): p is string => typeof p === 'string')) : undefined,
  });
}

function cleanRequest(o: Raw): IncomingRequest | undefined {
  const expiresAt = num(o.expiresAt);
  if (!isId(o.id) || expiresAt === undefined) return undefined;
  return {
    id: o.id, host: str(o.host, 200) ?? '', device: cleanText(str(o.device, 500) ?? '', 120) || 'device',
    names: Array.isArray(o.names) ? o.names.filter((n): n is string => typeof n === 'string').slice(0, 5).map((n) => cleanText(n, 120)) : [],
    files: count(o.files), bytes: count(o.bytes), expiresAt,
  };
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
  let panesJson = '[]';
  const screens = new Map<PaneId, ScreenSnapshot>();
  const seqs = new Map<PaneId, number>();
  let interest = { live: [] as PaneId[], preview: [] as PaneId[] };
  let ws: WebSocket | undefined;
  let attempt = 0;
  let retryTimer: NodeJS.Timeout | undefined;
  let pingTimer: NodeJS.Timeout | undefined;
  let lastSeen = 0;
  let abort: AbortController | undefined;
  /** The latest connect(). One that reconnect() overtook stops after its sign-in. */
  let run = 0;
  const pending = new Map<string, Pending>();
  // ----- files (P16) -----
  let features: string[] = [];
  let transfers: TransfersMsg | undefined;
  let transfersJson = '';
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
      // F63: this shows up in no transfer list, so at least say it here.
      if (req.op === 'host.push') {
        const names = req.files.slice(0, 3).map((f) => cleanText(f.path, 120)).join(', ');
        log(`peer ${name}: asked this Mac to send ${req.files.length} file(s) to ${req.ticket.addresses.join(' or ')} port ${req.ticket.port}: `
          + `${names}${req.files.length > 3 ? ', …' : ''}`);
      }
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
    transfersJson = '';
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

  /**
   * `GET /auth?token=`: the peer answers 303 with the session cookie. Reached on a loopback URL (an ssh
   * forward, two servers on one Mac), it also wants the key in the Location header (F18); older peers send none.
   */
  async function signIn(cfg: PeerConfig): Promise<{ cookie: string; key?: string }> {
    const ctl = abort = new AbortController();
    const t = setTimeout(() => ctl.abort(new DOMException('timed out', 'TimeoutError')), AUTH_TIMEOUT_MS);
    try {
      if (cfg.id !== undefined && cfg.key !== undefined) {
        if (!opts.signIn) throw new Error('linked Macs are not supported here');
        return await opts.signIn({ id: cfg.id, key: cfg.key, url: cfg.url }, ctl.signal);
      }
      const res = await fetch(`${cfg.url}/auth?token=${encodeURIComponent(cfg.token ?? '')}`, {
        redirect: 'manual', signal: ctl.signal,
      });
      if (res.status === 429) throw Object.assign(new Error('too many attempts, backing off'), { refused: true });
      if (res.status === 421) throw new Error('refused our Host header (use the Mac\'s .local name or IP, and --host 0.0.0.0)');
      if (res.status === 401) throw Object.assign(new Error('token refused'), { refused: true });
      const cookie = res.headers.getSetCookie().map((c) => c.split(';')[0]!).find((c) => c.startsWith('ct_auth='));
      if (!cookie) throw new Error(`sign-in answered ${res.status} without a session`);
      const location = res.headers.get('location') ?? '';
      const key = location.length <= 128 ? /^\/#k=([A-Za-z0-9_-]+)$/.exec(location)?.[1] : undefined;
      return { cookie, key };
    } finally {
      clearTimeout(t);
    }
  }

  async function connect(): Promise<void> {
    if (stopped) return;
    const mine = ++run;
    const cfg = opts.config();
    if (!cfg) return dropped('removed from peers.json');
    const why = (err: unknown, refused = false): string => (cfg.key !== undefined ? describeLinked(err, refused) : describe(err));
    let session: { cookie: string; key?: string };
    try {
      session = await signIn(cfg);
    } catch (err) {
      const refused = (err as { refused?: boolean } | undefined)?.refused === true;
      if (mine === run) dropped(why(err, refused), refused);
      return;
    }
    if (stopped || mine !== run) return;
    const url = new URL(cfg.url);
    // Protocols only with a key: a peer that sends none need not know them.
    const protocols = session.key ? [WS_PROTOCOL, `${WS_KEY_PREFIX}${session.key}`] : [];
    const sock = new WebSocket(`${url.protocol === 'https:' ? 'wss' : 'ws'}://${url.host}${WS_PATH}`, protocols, {
      headers: { Cookie: session.cookie, Origin: url.origin },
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
      // F60: whatever a peer sends, this server stays up.
      if (typeof msg !== 'object' || msg === null) return;
      try {
        handle(msg);
      } catch (err) {
        log(`peer ${name}: ignored a bad message (${describe(err)})`);
      }
    });
    sock.on('unexpected-response', (_req, res) => {
      const gateway = cfg.key !== undefined && res.statusCode !== undefined && res.statusCode >= 500; // Cloudflare, with nobody behind it
      closeOnce(res.statusCode === 401 ? 'session refused' : gateway ? MOVED : `upgrade answered ${res.statusCode}`, res.statusCode === 401 || res.statusCode === 429);
      res.resume();
    });
    sock.on('error', (err) => closeOnce(why(err)));
    sock.on('close', (code) => closeOnce(code === 4401 ? 'signed out by the peer' : 'connection closed'));
  }

  function sendRaw(msg: ClientMsg): boolean {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(msg));
    return true;
  }

  /**
   * False if the list is the same as before. Two Macs that list each other pass on every change they're told about:
   * passing on what isn't one would never end.
   */
  function setPanes(v: unknown): boolean {
    const next = cleanPeerPanes(v);
    const json = JSON.stringify(next);
    if (json === panesJson) return false;
    panes = next;
    panesJson = json;
    for (const id of [...screens.keys()]) if (!panes.some((p) => p.id === id)) screens.delete(id);
    return true;
  }

  function offerFiles(): void {
    if (state.status === 'online' && features.includes(FEATURE_FILES) && shares()) sendRaw({ t: 'filesOffer', name: serve!.self });
  }

  function sendInterest(): void {
    sendRaw({ t: 'subscribe', live: interest.live, preview: interest.preview });
  }

  function handle(msg: ServerMsg): void {
    switch (msg.t) {
      case 'hello': {
        attempt = 0;
        const changed = setPanes(msg.panes);
        features = Array.isArray(msg.features) ? msg.features.filter((f) => typeof f === 'string').slice(0, 32) : [];
        setStatus('online');
        offerFiles();
        sendInterest();
        if (changed) ee.emit('panes');
        return;
      }
      case 'panes':
        if (setPanes(msg.panes)) ee.emit('panes');
        return;
      case 'screen': {
        if (typeof msg.pane !== 'string' || !PEER_PANE_RE.test(msg.pane) || !Array.isArray(msg.lines)) return;
        if (msg.history) {
          for (const p of pending.values()) {
            if (p.history?.pane !== msg.pane || p.history.lines) continue;
            p.history.lines = lines(msg.lines);
            p.history.truncated = msg.truncated === true;
            break;
          }
          return;
        }
        if (!panes.some((p) => p.id === msg.pane)) return; // F64: a screen is kept only for a listed pane
        // This server numbers the screens itself, so a peer that restarted (its seq starts over) can't look stale.
        const seq = (seqs.get(msg.pane) ?? 0) + 1;
        seqs.set(msg.pane, seq);
        const x = num(msg.cursor?.x);
        const y = num(msg.cursor?.y);
        // An older peer doesn't cap its screens.
        const cap = capScreen({ lines: lines(msg.lines), ...(x !== undefined && y !== undefined ? { cursor: { x, y } } : {}) });
        const snap: ScreenSnapshot = { pane: msg.pane, seq, ...cap, ...(msg.truncated === true ? { truncated: true } : {}) };
        screens.set(msg.pane, snap);
        ee.emit('screen', snap);
        return;
      }
      case 'event':
        if (typeof msg.pane === 'string' && PEER_PANE_RE.test(msg.pane) && typeof msg.kind === 'string') {
          const message = str(msg.message, 2000);
          ee.emit('event', { pane: msg.pane, kind: msg.kind.slice(0, 32), at: num(msg.at) ?? Date.now(), ...(message !== undefined ? { message } : {}) });
        }
        return;
      case 'ack': {
        const p = pending.get(msg.id);
        if (!p) return;
        clearTimeout(p.timer);
        pending.delete(msg.id);
        p.resolve(defined({ t: 'ack', id: msg.id, ok: msg.ok === true, error: str(msg.error, 500), mode: str(msg.mode, 32) as typeof msg.mode }));
        return;
      }
      case 'filesReply': {
        const p = filesPending.get(msg.id);
        if (!p) return;
        clearTimeout(p.timer);
        filesPending.delete(msg.id);
        if (msg.ok) p.resolve(msg.result);
        else p.reject(remoteError(msg.code, msg.error));
        return;
      }
      case 'transfers': {
        if (typeof msg.self !== 'string' || !Array.isArray(msg.transfers) || !Array.isArray(msg.requests)) return;
        const next: TransfersMsg = {
          t: 'transfers', self: msg.self.slice(0, 200),
          transfers: each(msg.transfers, cleanTransfer), requests: each(msg.requests, cleanRequest),
        };
        const json = JSON.stringify(next);
        if (json === transfersJson) return;
        transfers = next;
        transfersJson = json;
        ee.emit('transfers');
        return;
      }
      case 'filesCall':
        if (typeof msg.id === 'string') void answerCall(msg.id, msg.req);
        return;
      default:
    }
  }

  /**
   * Rejects the caller as soon as `signal` aborts, and leaves the request pending until its ack or timeout: history
   * replies are matched by pane, so a forgotten one's late reply would go to the next request for that pane.
   */
  function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
      const stop = (): void => reject(new Error('cancelled'));
      signal.addEventListener('abort', stop);
      work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
    });
  }

  function request(build: (id: string) => ClientMsg, history?: Pending['history']): Promise<Extract<ServerMsg, { t: 'ack' }>> {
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
      pending.set(id, { resolve, reject, timer, history });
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
    async history(pane: PaneId, lines: number, signal?: AbortSignal): Promise<Capture> {
      if (signal?.aborted) throw new Error('cancelled');
      const reply: NonNullable<Pending['history']> = { pane }; // filled by the screen that comes before the ack
      const work = request((id) => ({ t: 'history', id, pane, lines }), reply);
      check(await (signal ? abortable(work, signal) : work));
      return { lines: reply.lines ?? [], ...(reply.truncated ? { truncated: true } : {}) };
    },
    hasFiles: () => features.includes(FEATURE_FILES),
    files,
    transfers: () => transfers,
    serveFiles(self: string, handler: (req: HostRequest) => Promise<unknown>) {
      serve = { self, handler };
      offerFiles();
    },
    start() {
      stopped = false;
      void connect();
    },
    reconnect() {
      if (stopped) return;
      attempt = 0;
      clearTimeout(retryTimer);
      clearInterval(pingTimer);
      abort?.abort();
      const old = ws;
      ws = undefined; // first, so that its close isn't taken for a lost connection
      old?.terminate();
      failAll(`${name} is not connected`);
      setStatus('connecting');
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
