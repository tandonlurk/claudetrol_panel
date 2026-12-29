// The client store: connection state machine, wire message handling and commands.
// Semantics follow docs/PROTOCOL.md. Kept free of React so it can be driven from a node script.
import {
  FEATURE_DEVICES, FEATURE_FILES, MAX_HISTORY_LINES, MAX_INPUT_BYTES, PROTOCOL_VERSION,
  type ClientMsg, type DeviceList, type DevicesRequest, type EventMsg, type FilesRequest, type HostInfo, type Key, type PaneId, type PaneInfo, type ServerMsg, type SettableMode,
} from '@claudetrol/shared';
import { FilesFailure } from '../contracts';
import type {
  AckEntry, CommandType, ConnState, DevicesState, FilesState, PaneHistory, PaneScreen, Sent, Store, StoreState,
} from '../contracts';
import { cleanPane, showBidi, stripBidi } from '../lib/bidi';
import { defaultTransport, SOCKET_OPEN, type LogoutResult, type SocketLike, type Transport } from './transport';

const PING_MS = 20_000;
/** No message of any kind for this long: the socket is dead. */
const SILENCE_MS = 45_000;
const WATCHDOG_MS = 5_000;
/** Socket created but no `hello` yet. */
const HELLO_TIMEOUT_MS = 10_000;
/** After returning to the foreground: a ping must be answered within this. */
const PROBE_MS = 4_000;
/** P3: after a 429, wait this long before offering "Try again". */
const RATE_LIMIT_WAIT_MS = 60_000;
/** P3: the server closes a socket with this code when its session has ended. */
const CLOSE_SESSION_ENDED = 4401;
const ACK_TIMEOUT_MS = 20_000;
/**
 * A history reply can be 8 MiB (P6), over a minute on a slow link, and pongs and acks queue behind
 * it. While a history request is unacked, silence and ack timeouts wait up to this long instead and
 * the foreground probe is skipped, so a slow pull isn't aborted by our own reconnect.
 */
const HISTORY_WAIT_MS = 120_000;
/** Longer than the server's own limit for asking another Mac, so its answer says what went wrong. */
const FILES_TIMEOUT_MS = 45_000;
const NO_FILES: FilesState = { on: false, transfers: [], requests: [] };
const NO_DEVICES: DevicesState = { on: false };
const DEVICES_TIMEOUT_MS = 15_000;
const MAX_ACKS = 100;
const BACKOFF_MS = [500, 1000, 2000, 4000, 8000, 10_000];
/** conn.lastMessageAt is refreshed at most this often (the exact value drives the watchdog). */
const LAST_MESSAGE_RESOLUTION_MS = 1000;

type Timer = ReturnType<typeof setTimeout>;

export interface StoreImpl extends Store {
  /** Check the session and connect. Idempotent. */
  start(): void;
  /** Close the socket, clear every timer and listener (tests, HMR). */
  stop(): void;
  /** Swap the session check / socket (the mock). Call before start(). */
  setTransport(t: Partial<Transport>): void;
}

const isOnline = (): boolean =>
  typeof navigator === 'undefined' || typeof navigator.onLine !== 'boolean' ? true : navigator.onLine;

function sameMembers(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const x = [...a].sort();
  const y = [...b].sort();
  return x.every((v, i) => v === y[i]);
}

function uniq(ids: readonly PaneId[]): PaneId[] {
  return [...new Set(ids.filter((id) => typeof id === 'string' && id.length > 0))];
}

/** Drop records for panes that are gone; returns the same object when nothing changed. */
function prune<T>(rec: Readonly<Record<PaneId, T>>, keep: ReadonlySet<PaneId>): Readonly<Record<PaneId, T>> {
  let out: Record<PaneId, T> | undefined;
  for (const id of Object.keys(rec)) {
    if (keep.has(id)) continue;
    out ??= { ...rec };
    delete out[id];
  }
  return out ?? rec;
}

const utf8 = typeof TextEncoder !== 'undefined' ? new TextEncoder() : undefined;
const byteLength = (s: string): number => (utf8 ? utf8.encode(s).length : s.length * 3);

export function createStore(): StoreImpl {
  let transport: Transport = defaultTransport;
  let state: StoreState = {
    conn: { status: 'checking', attempt: 0, online: isOnline(), mock: false },
    panes: [],
    hosts: [],
    files: NO_FILES,
    devices: NO_DEVICES,
    screens: {},
    history: {},
    acks: {},
    latestAck: {},
  };
  const listeners = new Set<() => void>();
  const eventListeners = new Set<(ev: EventMsg) => void>();

  let started = false;
  /** Bumped whenever an attempt starts or the store stops; async results from older attempts are dropped. */
  let gen = 0;
  let checking = false;
  let sock: SocketLike | null = null;
  /** `hello` received on `sock`. */
  let sockOpen = false;
  /** signOut() in flight: the server closes our socket with 4401 before its 204 arrives; signOut() handles it. */
  let signingOut = false;

  let retryTimer: Timer | undefined;
  let helloTimer: Timer | undefined;
  let probeTimer: Timer | undefined;
  let pingTimer: ReturnType<typeof setInterval> | undefined;
  let watchdogTimer: ReturnType<typeof setInterval> | undefined;

  let lastMessageAt = 0;
  /** Per-pane last live seq. Reset on every hello (a restarted server restarts seqs). */
  let lastSeq = new Map<PaneId, number>();

  let wantedSub: { live: PaneId[]; preview: PaneId[] } | null = null;
  let sentSub: { live: PaneId[]; preview: PaneId[] } | null = null;

  const pending = new Map<string, { resolve: (e: AckEntry) => void; timer: Timer }>();
  /** Requests answered by a `filesReply` or `devicesReply`. */
  const asked = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: Timer }>();
  let ackOrder: string[] = [];
  let idCounter = 0;
  const idPrefix = Math.random().toString(36).slice(2, 8);

  let removeWindowListeners: (() => void) | undefined;

  // ---------- state plumbing ----------

  function emit(): void {
    for (const l of [...listeners]) l();
  }

  function setState(next: StoreState): void {
    if (next === state) return;
    state = next;
    emit();
  }

  function connWith(patch: Partial<ConnState>): ConnState {
    const cur = state.conn;
    let changed = false;
    for (const k of Object.keys(patch) as (keyof ConnState)[]) {
      if (!Object.is(cur[k], patch[k])) { changed = true; break; }
    }
    return changed ? { ...cur, ...patch } : cur;
  }

  function setConn(patch: Partial<ConnState>): void {
    const conn = connWith(patch);
    if (conn !== state.conn) setState({ ...state, conn });
  }

  /** The hosts list from a hello/panes message: dropped if malformed, and the old array kept if nothing changed. */
  function cleanHosts(prev: HostInfo[], raw: unknown): HostInfo[] {
    const next: HostInfo[] = [];
    if (Array.isArray(raw)) {
      for (const h of raw as Partial<HostInfo>[]) {
        if (!h || typeof h.name !== 'string' || typeof h.status !== 'string') continue;
        next.push({
          name: stripBidi(h.name), status: h.status, ...(h.local ? { local: true } : {}),
          ...(typeof h.error === 'string' ? { error: stripBidi(h.error) } : {}),
        });
      }
    }
    return JSON.stringify(prev) === JSON.stringify(next) ? prev : next;
  }

  function withPanes(s: StoreState, received: PaneInfo[], hosts?: unknown): StoreState {
    const panes = received.map(cleanPane);
    const ids = new Set(panes.map((p) => p.id));
    for (const id of [...lastSeq.keys()]) if (!ids.has(id)) lastSeq.delete(id);
    return { ...s, panes, hosts: cleanHosts(s.hosts, hosts), screens: prune(s.screens, ids), history: prune(s.history, ids) };
  }

  const clear = (t: Timer | undefined): undefined => {
    if (t !== undefined) clearTimeout(t);
    return undefined;
  };

  // ---------- connection ----------

  const busy = (): boolean => checking || (sock !== null && !sockOpen);
  /** A history request is sent and not yet acked (its reply arrives just before the ack). */
  const historyPending = (): boolean => [...pending.keys()].some((id) => state.acks[id]?.type === 'history');
  /** Signed out or rate-limited (P3): nothing retries until the user asks. */
  const halted = (): boolean => state.conn.status === 'unauthorized' || state.conn.status === 'rate_limited';

  /** One connection attempt: session check, then socket, then wait for hello. */
  async function attempt(): Promise<void> {
    if (!started || busy() || sock) return;
    retryTimer = clear(retryTimer);
    const my = ++gen;
    checking = true;
    if (state.conn.status === 'reconnecting') setConn({ retryAt: undefined });
    const res = await transport.checkSession();
    if (my !== gen) return; // stopped or superseded
    checking = false;
    if (res.status === 'unauthorized') return signedOut();
    if (res.status === 'rate_limited') return rateLimited();
    if (res.status === 'error') {
      // A check the user asked for while signed out: report it, but don't start a retry loop.
      if (halted()) {
        setConn({ error: res.error });
        return;
      }
      failed(res.error);
      return;
    }
    const s = state.conn.status;
    setConn({
      status: s === 'reconnecting' ? 'reconnecting' : 'connecting',
      serverVersion: res.info.serverVersion,
      ...(halted() ? { error: undefined, retryAt: undefined } : {}),
    });
    openSocket();
  }

  /**
   * P3: the socket failed to open, or closed with 4401. Browsers hide the upgrade's HTTP status, so
   * ask /api/session now: 401 means signed out and 429 means wait; anything else takes the normal backoff.
   */
  async function recheck(error: string): Promise<void> {
    retryTimer = clear(retryTimer);
    const my = ++gen;
    checking = true;
    setConn({ status: 'reconnecting', retryAt: undefined, error });
    const res = await transport.checkSession();
    if (my !== gen) return;
    checking = false;
    if (res.status === 'unauthorized') return signedOut();
    if (res.status === 'rate_limited') return rateLimited();
    failed(res.status === 'error' ? res.error : error);
  }

  /** Stop everything in flight: the socket, the retry timer and any session check. */
  function halt(): void {
    gen++;
    checking = false;
    retryTimer = clear(retryTimer);
    dropSocket();
  }

  /**
   * Forget what the ended session showed (pane list, screens, scrollback), so a signed-out phone
   * keeps none of it on screen or in memory.
   */
  function forgetSession(patch: Partial<ConnState>): void {
    lastSeq = new Map();
    sentSub = null;
    setState({ ...state, conn: connWith(patch), panes: [], hosts: [], files: NO_FILES, devices: NO_DEVICES, screens: {}, history: {} });
  }

  /** P3, 401: signed out. No more automatic checks; the user scans a new code or taps "Check again". */
  function signedOut(): void {
    halt();
    forgetSession({ status: 'unauthorized', attempt: 0, retryAt: undefined, error: undefined });
  }

  /** P3, 429: too many failed attempts from this IP. Offer "Try again" after a minute; never retry by itself. */
  function rateLimited(): void {
    halt();
    forgetSession({ status: 'rate_limited', attempt: 0, retryAt: Date.now() + RATE_LIMIT_WAIT_MS, error: undefined });
  }

  function openSocket(): void {
    let ws: SocketLike;
    try {
      ws = transport.createSocket(transport.socketUrl());
    } catch {
      failed('Could not open the socket');
      return;
    }
    sock = ws;
    sockOpen = false;
    ws.onopen = () => {
      if (sock === ws) lastMessageAt = Date.now();
    };
    ws.onmessage = (ev) => {
      if (sock === ws) onMessage(ev.data);
    };
    ws.onclose = (ev) => {
      if (sock !== ws) return;
      const wasOpen = sockOpen;
      dropSocket();
      const ended = ev?.code === CLOSE_SESSION_ENDED;
      if (ended && signingOut) return; // expected; no recheck (it would flash "Reconnecting" and count a failure)
      if (ended || !wasOpen) void recheck(ended ? 'The server ended this session' : 'Could not connect');
      else failed('Connection lost');
    };
    ws.onerror = () => { /* 'close' follows */ };
    helloTimer = setTimeout(() => {
      helloTimer = undefined;
      if (sock !== ws || sockOpen) return;
      dropSocket();
      failed('No response from the server');
    }, HELLO_TIMEOUT_MS);
  }

  /** Forget the socket: detach, close, stop liveness timers, fail pending commands. */
  function dropSocket(): void {
    const ws = sock;
    sock = null;
    sockOpen = false;
    sentSub = null;
    helloTimer = clear(helloTimer);
    probeTimer = clear(probeTimer);
    if (pingTimer !== undefined) clearInterval(pingTimer);
    if (watchdogTimer !== undefined) clearInterval(watchdogTimer);
    pingTimer = watchdogTimer = undefined;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try { ws.close(); } catch { /* already closed */ }
    }
    for (const id of [...pending.keys()]) settle(id, false, 'disconnected');
    for (const [id, p] of [...asked]) {
      asked.delete(id);
      clearTimeout(p.timer);
      p.reject(new FilesFailure('offline', 'connection lost'));
    }
  }

  /** An attempt failed or the socket died: back off and retry. */
  function failed(error: string): void {
    retryTimer = clear(retryTimer);
    const attemptNo = state.conn.attempt + 1;
    const base = BACKOFF_MS[Math.min(attemptNo - 1, BACKOFF_MS.length - 1)];
    const delay = Math.round(base * (0.9 + Math.random() * 0.2));
    setConn({ status: 'reconnecting', attempt: attemptNo, retryAt: Date.now() + delay, error });
    retryTimer = setTimeout(() => { retryTimer = undefined; void attempt(); }, delay);
  }

  /** The open socket is presumed dead: reconnect immediately (no backoff wait). */
  function reconnectAfterDeadSocket(error: string): void {
    dropSocket();
    setConn({ status: 'reconnecting', attempt: state.conn.attempt + 1, retryAt: undefined, error });
    void attempt();
  }

  function startLiveness(ws: SocketLike): void {
    pingTimer = setInterval(() => sendRaw({ t: 'ping' }), PING_MS);
    watchdogTimer = setInterval(() => {
      const limit = historyPending() ? HISTORY_WAIT_MS : SILENCE_MS;
      if (sock === ws && Date.now() - lastMessageAt > limit) reconnectAfterDeadSocket('Connection timed out');
    }, WATCHDOG_MS);
  }

  /** Skip the backoff and try now. Signed out or rate-limited: the one way to check again (P3). */
  function reconnectNow(): void {
    if (!started || state.conn.status === 'open' || busy()) return;
    if (state.conn.status === 'rate_limited' && (state.conn.retryAt ?? 0) > Date.now()) return;
    retryTimer = clear(retryTimer);
    void attempt();
  }

  /** Back in the foreground (iOS silently kills background sockets). */
  function onForeground(): void {
    setConn({ online: isOnline() });
    if (!started || halted()) return;
    if (sock && sockOpen) {
      if (sock.readyState !== SOCKET_OPEN) {
        reconnectAfterDeadSocket('Connection lost');
        return;
      }
      // The pong would queue behind the history reply; the watchdog still covers a dead socket.
      if (probeTimer !== undefined || historyPending()) return;
      const ws = sock;
      const sentAt = Date.now();
      sendRaw({ t: 'ping' });
      probeTimer = setTimeout(() => {
        probeTimer = undefined;
        if (sock === ws && lastMessageAt < sentAt) reconnectAfterDeadSocket('Connection lost while in the background');
      }, PROBE_MS);
      return;
    }
    reconnectNow();
  }

  function addWindowListeners(): void {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const onOnline = () => onForeground();
    const onOffline = () => setConn({ online: false });
    const onVisibility = () => {
      if (document.visibilityState === 'visible') onForeground();
    };
    const onPageShow = () => onForeground();
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    window.addEventListener('pageshow', onPageShow);
    document.addEventListener('visibilitychange', onVisibility);
    removeWindowListeners = () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('pageshow', onPageShow);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }

  // ---------- incoming ----------

  function onMessage(data: unknown): void {
    const now = Date.now();
    lastMessageAt = now;
    probeTimer = clear(probeTimer);
    if (now - (state.conn.lastMessageAt ?? 0) >= LAST_MESSAGE_RESOLUTION_MS) setConn({ lastMessageAt: now });

    let msg: ServerMsg;
    try {
      msg = JSON.parse(typeof data === 'string' ? data : String(data)) as ServerMsg;
    } catch {
      console.warn('[claudetrol] ignoring malformed message from server', data);
      return;
    }
    if (!msg || typeof msg !== 'object' || typeof (msg as { t?: unknown }).t !== 'string') {
      console.warn('[claudetrol] ignoring message without a type', msg);
      return;
    }

    switch (msg.t) {
      case 'hello': return onHello(msg.protocol, msg.serverVersion, msg.panes, msg.hosts, msg.features);
      case 'panes':
        if (Array.isArray(msg.panes)) setState(withPanes(state, msg.panes, msg.hosts));
        return;
      case 'screen': return onScreen(msg);
      case 'event': {
        const ev = typeof msg.message === 'string' ? { ...msg, message: stripBidi(msg.message) } : msg;
        for (const l of [...eventListeners]) {
          try { l(ev); } catch (err) { console.error('[claudetrol] event listener failed', err); }
        }
        return;
      }
      case 'ack':
        return settle(msg.id, msg.ok === true, typeof msg.error === 'string' ? stripBidi(msg.error) : msg.error, msg.mode);
      case 'error':
        console.warn('[claudetrol] server error:', msg.message);
        return;
      case 'pong': return;
      case 'filesReply':
        return answered(msg.id, msg.ok, msg.result, () => new FilesFailure(msg.code ?? 'failed', stripBidi(String(msg.error ?? 'failed'))));
      case 'devicesReply':
        return answered(msg.id, msg.ok, msg.result, () => new Error(stripBidi(String(msg.error ?? 'failed'))));
      case 'deviceList':
        return setDevices(msg);
      case 'transfers':
        if (!Array.isArray(msg.transfers) || !Array.isArray(msg.requests)) return;
        setState({
          ...state,
          files: {
            on: true,
            transfers: msg.transfers.map((t) => ({
              ...t, title: showBidi(String(t.title)), from: showBidi(String(t.from)), to: showBidi(String(t.to)),
              ...(t.error !== undefined ? { error: stripBidi(String(t.error)) } : {}),
            })),
            requests: msg.requests.map((r) => ({ ...r, device: showBidi(String(r.device)), names: r.names.map((n) => showBidi(String(n))) })),
          },
        });
        return;
      default:
        console.warn('[claudetrol] ignoring unknown message', msg);
    }
  }

  function setDevices(list: DeviceList): void {
    if (!Array.isArray(list.devices)) return;
    const { devices, tunnel, tunnelHost, macs, viewers, pair } = list;
    setState({
      ...state,
      devices: {
        on: true,
        list: {
          devices, tunnel, ...(tunnelHost ? { tunnelHost } : {}),
          // P20. Other Macs chose these names.
          ...(Array.isArray(macs) ? { macs: macs.map((m) => ({ ...m, ...(m.error ? { error: stripBidi(m.error) } : {}) })) } : {}),
          ...(Array.isArray(viewers) ? { viewers: viewers.map((v) => ({ ...v, name: showBidi(v.name) })) } : {}),
          ...(pair && Array.isArray(pair.found) ? {
            pair: {
              ...pair, found: pair.found.map((f) => ({ ...f, name: showBidi(f.name) })),
              ...(pair.mac ? { mac: showBidi(pair.mac) } : {}), ...(pair.error ? { error: stripBidi(pair.error) } : {}),
            },
          } : {}),
        },
      },
    });
  }

  function answered(id: string, ok: boolean, result: unknown, error: () => Error): void {
    const p = asked.get(id);
    if (!p) return;
    asked.delete(id);
    clearTimeout(p.timer);
    if (ok) p.resolve(result);
    else p.reject(error());
  }

  function onHello(protocol: number, serverVersion: string, panes: PaneInfo[], hosts?: unknown, features?: unknown): void {
    const ws = sock;
    if (!ws) return;
    const first = !sockOpen;
    sockOpen = true;
    helloTimer = clear(helloTimer);
    lastSeq = new Map();
    const error = protocol !== PROTOCOL_VERSION
      ? `Protocol mismatch: the server speaks v${protocol}, this app v${PROTOCOL_VERSION}. Reload to update.`
      : undefined;
    const conn = connWith({
      status: 'open', attempt: 0, retryAt: undefined, serverVersion, error, lastMessageAt: Date.now(),
    });
    const has = (f: string): boolean => Array.isArray(features) && features.includes(f);
    setState(withPanes({
      ...state, conn,
      files: has(FEATURE_FILES) ? { ...state.files, on: true } : NO_FILES,
      devices: has(FEATURE_DEVICES) ? { ...state.devices, on: true } : NO_DEVICES,
    }, Array.isArray(panes) ? panes : [], hosts));
    if (first) startLiveness(ws);
    sentSub = null;
    flushSubscription();
  }

  function onScreen(msg: Extract<ServerMsg, { t: 'screen' }>): void {
    const { pane, seq, lines } = msg;
    if (typeof pane !== 'string' || typeof seq !== 'number' || !Array.isArray(lines)) {
      console.warn('[claudetrol] ignoring malformed screen', msg);
      return;
    }
    const now = Date.now();
    if (msg.history) {
      const h = state.history[pane];
      if (!h) return; // cleared while loading
      const next: PaneHistory = {
        status: 'ready', lines, requestedLines: h.requestedLines, receivedAt: now,
        ...(msg.truncated === true ? { truncated: true } : {}),
      };
      setState({ ...state, history: { ...state.history, [pane]: next } });
      return;
    }
    const last = lastSeq.get(pane);
    if (last !== undefined && seq <= last) return;
    lastSeq.set(pane, seq);
    const screen: PaneScreen = { seq, lines, receivedAt: now, ...(msg.cursor ? { cursor: msg.cursor } : {}) };
    setState({ ...state, screens: { ...state.screens, [pane]: screen } });
  }

  // ---------- outgoing ----------

  function sendRaw(msg: ClientMsg): boolean {
    if (!sock || !sockOpen || sock.readyState !== SOCKET_OPEN) return false;
    try {
      sock.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  function flushSubscription(): void {
    if (!wantedSub || !sockOpen) return;
    if (sentSub && sameMembers(sentSub.live, wantedSub.live) && sameMembers(sentSub.preview, wantedSub.preview)) return;
    if (sendRaw({ t: 'subscribe', live: wantedSub.live, preview: wantedSub.preview })) sentSub = wantedSub;
  }

  function addAck(entry: AckEntry): void {
    const acks: Record<string, AckEntry> = { ...state.acks, [entry.id]: entry };
    const latestAck = { ...state.latestAck, [`${entry.pane}|${entry.type}`]: entry.id };
    ackOrder.push(entry.id);
    let excess = ackOrder.length - MAX_ACKS;
    if (excess > 0) {
      const keep = new Set(Object.values(latestAck));
      ackOrder = ackOrder.filter((id) => {
        if (excess <= 0 || pending.has(id) || keep.has(id)) return true;
        delete acks[id];
        excess--;
        return false;
      });
    }
    setState({ ...state, acks, latestAck });
  }

  function settle(id: string, ok: boolean, error?: string, mode?: AckEntry['mode']): void {
    const p = pending.get(id);
    if (!p) return; // already settled (timeout) or unknown
    pending.delete(id);
    clearTimeout(p.timer);
    const prev = state.acks[id];
    if (!prev) return;
    const entry: AckEntry = {
      ...prev,
      status: ok ? 'ok' : 'failed',
      settledAt: Date.now(),
      ...(error !== undefined ? { error } : ok ? {} : { error: 'failed' }),
      ...(mode !== undefined ? { mode } : {}),
    };
    let history = state.history;
    if (entry.type === 'history' && state.latestAck[`${entry.pane}|history`] === id) {
      const h = history[entry.pane];
      if (h && h.status === 'loading') {
        history = {
          ...history,
          [entry.pane]: { ...h, status: 'failed', error: ok ? 'No history received' : entry.error },
        };
      }
    }
    setState({ ...state, acks: { ...state.acks, [id]: entry }, history });
    p.resolve(entry);
  }

  /** Fails the command after `ms`, or keeps waiting (up to HISTORY_WAIT_MS) while a history reply is due. */
  function ackTimer(id: string, sentAt: number, ms: number): Timer {
    return setTimeout(() => {
      const p = pending.get(id);
      if (!p) return;
      const left = sentAt + HISTORY_WAIT_MS - Date.now();
      if (left > 0 && historyPending()) p.timer = ackTimer(id, sentAt, left);
      else settle(id, false, 'timeout');
    }, ms);
  }

  /** Sends a request that is answered by a reply with its result, not by an ack. */
  function ask<T>(build: (id: string) => ClientMsg, ms: number, fail: (why: string) => Error): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = `${idPrefix}-${(++idCounter).toString(36)}`;
      if (!sendRaw(build(id))) return reject(fail('not connected'));
      const timer = setTimeout(() => {
        asked.delete(id);
        reject(fail('no answer'));
      }, ms);
      asked.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
    });
  }

  function command(
    type: CommandType, pane: PaneId, build: (id: string) => ClientMsg,
    extra: Partial<AckEntry> = {}, preError?: string,
  ): Sent {
    const id = `${idPrefix}-${(++idCounter).toString(36)}`;
    let resolve!: (e: AckEntry) => void;
    const ack = new Promise<AckEntry>((r) => { resolve = r; });
    const sentAt = Date.now();
    pending.set(id, { resolve, timer: ackTimer(id, sentAt, ACK_TIMEOUT_MS) });
    addAck({ id, type, pane, status: 'pending', sentAt, ...extra });
    const error = preError ?? (!sockOpen ? 'not connected' : !sendRaw(build(id)) ? 'disconnected' : undefined);
    if (error) settle(id, false, error);
    return { id, ack };
  }

  // ---------- public API ----------

  const store: StoreImpl = {
    getState: () => state,
    subscribeState(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    onEvent(listener) {
      eventListeners.add(listener);
      return () => { eventListeners.delete(listener); };
    },

    subscribe(live, preview) {
      const next = { live: uniq(live), preview: uniq(preview) };
      if (wantedSub && sameMembers(wantedSub.live, next.live) && sameMembers(wantedSub.preview, next.preview)) return;
      wantedSub = next;
      flushSubscription();
    },

    sendInput(pane, text, submit) {
      const tooLong = byteLength(text) > MAX_INPUT_BYTES ? 'too long' : undefined;
      return command('input', pane, (id) => ({ t: 'input', id, pane, text, submit }), {}, tooLong);
    },

    sendKeys(pane, keys: Key[]) {
      return command('keys', pane, (id) => ({ t: 'keys', id, pane, keys: [...keys] }));
    },

    setMode(pane, mode: SettableMode) {
      return command('setMode', pane, (id) => ({ t: 'setMode', id, pane, mode }), { requestedMode: mode });
    },

    requestHistory(pane, lines) {
      const n = Math.min(MAX_HISTORY_LINES, Math.max(1, Math.floor(Number.isFinite(lines) ? lines : MAX_HISTORY_LINES)));
      const prev = state.history[pane];
      const loading: PaneHistory = {
        status: 'loading', lines: prev?.lines ?? [], requestedLines: n, ...(prev?.truncated ? { truncated: true } : {}),
      };
      setState({ ...state, history: { ...state.history, [pane]: loading } });
      return command('history', pane, (id) => ({ t: 'history', id, pane, lines: n }));
    },

    clearHistory(pane) {
      if (!(pane in state.history)) return;
      const history = { ...state.history };
      delete history[pane];
      setState({ ...state, history });
    },

    files<T>(req: FilesRequest): Promise<T> {
      return ask<T>((id) => ({ t: 'files', id, req }), FILES_TIMEOUT_MS, (why) => new FilesFailure('offline', why));
    },

    async devices<T>(req: DevicesRequest): Promise<T> {
      const result = await ask<T>((id) => ({ t: 'devices', id, req }), DEVICES_TIMEOUT_MS, (why) => new Error(why));
      if (req.op === 'list') setDevices(result as DeviceList);
      return result;
    },

    reconnectNow,

    async signOut() {
      if (signingOut) return { ok: false, error: 'Already signing out' };
      signingOut = true;
      let res: LogoutResult;
      try {
        res = await transport.logout();
      } finally {
        signingOut = false;
      }
      if (res.status === 'ok') {
        if (started) signedOut();
        return { ok: true };
      }
      // The socket may have closed with 4401 meanwhile (the server got the request after all): find out.
      if (started && !halted() && !sock && !busy() && retryTimer === undefined) void recheck('Connection lost');
      return { ok: false, error: res.error };
    },

    start() {
      if (started) return;
      started = true;
      setConn({ online: isOnline(), mock: transport.mock });
      addWindowListeners();
      void attempt();
    },

    stop() {
      if (!started) return;
      started = false;
      gen++;
      checking = false;
      retryTimer = clear(retryTimer);
      dropSocket();
      removeWindowListeners?.();
      removeWindowListeners = undefined;
    },

    setTransport(t) {
      transport = { ...transport, ...t };
      setConn({ mock: transport.mock });
    },
  };
  return store;
}
