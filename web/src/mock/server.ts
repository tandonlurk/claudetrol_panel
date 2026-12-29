// The mock Claudetrol server: implements docs/PROTOCOL.md over in-memory "sockets" so the app can't
// tell it from the real one. No DOM: timers and callbacks only (drive it from node with tsx).
import {
  FEATURE_DEVICES, FEATURE_FILES, KEYS, MAX_HISTORY_LINES, MAX_INPUT_BYTES, PROTOCOL_VERSION, SETTABLE_MODES,
  type AckMsg, type ClaudeAlertKind, type ClientMsg, type Key, type PaneEventKind, type PaneId, type PaneInfo,
  type ServerMsg, type SessionInfo, type SettableMode, type TunnelState,
} from '@claudetrol/shared';
import type { LogoutResult, SessionResult } from '../data/transport';
import { rand } from './ansi';
import { ClaudeSim } from './claude';
import { MockDevices } from './devices';
import { MockFiles } from './files';
import { LEDGER_TASKS, PANEL_TASKS } from './content';
import { ShellSim } from './shell';
import { COLS, ROWS, SimClock, type PaneSim } from './sim';

export const MOCK_SERVER_VERSION = '0.1.0-mock';
const TICK_MS = 100;
const LIVE_MS = 200;
const PREVIEW_MS = 1000;
const MODE_STEP_MS = 150;
const MAX_MODE_PRESSES = 6;
/** P3: close code for the sockets of a session that ended (logout, idle expiry). */
const CLOSE_SIGNED_OUT = 4401;
/** C0 and C1 control characters except tab and newline (PROTOCOL.md P1). */
const CONTROL_CHARS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

/** Same as the real server's sanitizeInput (server/src/actions.ts, P1). */
function sanitizeInput(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(CONTROL_CHARS, '');
}

type Timer = ReturnType<typeof setTimeout>;

/** The client end of a connection, implemented by MockSocket. */
export interface Peer {
  /** Deliver one server message (JSON text) to the client. */
  deliver(json: string): void;
  /** The server closed the connection: a network loss (1006) by default, or `code`, e.g. 4401 for an ended session. */
  drop(code?: number): void;
}

export class MockConn {
  open = true;
  live = new Set<PaneId>();
  preview = new Set<PaneId>();
  /** Last screen sent per pane: its seq and when. */
  sent = new Map<PaneId, { seq: number; at: number }>();
  readonly peer: Peer;
  constructor(peer: Peer) {
    this.peer = peer;
  }
}

interface PaneRec {
  sim: PaneSim;
  seq: number;
  key: string;
  lines: string[];
  cursor?: { x: number; y: number };
}

type ParseResult = { ok: true; msg: ClientMsg } | { ok: false; error: string; id?: string };

const KEY_SET: ReadonlySet<string> = new Set(KEYS);
const MODE_SET: ReadonlySet<string> = new Set(SETTABLE_MODES);
const utf8 = new TextEncoder();

/** Same validation rules as the real server (server/src/ws.ts). */
export function parseClientMessage(raw: string): ParseResult {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'invalid JSON' };
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return { ok: false, error: 'message must be a JSON object' };
  const m = data as Record<string, unknown>;
  const t = m.t;
  if (t === 'ping') return { ok: true, msg: { t: 'ping' } };
  const isPaneList = (v: unknown): v is string[] => Array.isArray(v) && v.every((p) => typeof p === 'string' && p.length > 0);
  if (t === 'subscribe') {
    if (!isPaneList(m.live)) return { ok: false, error: 'live must be an array of pane ids' };
    if (!isPaneList(m.preview)) return { ok: false, error: 'preview must be an array of pane ids' };
    return { ok: true, msg: { t, live: [...new Set(m.live)], preview: [...new Set(m.preview)] } };
  }
  if ((t === 'files' || t === 'devices') && typeof m.id === 'string') return { ok: true, msg: m as unknown as ClientMsg };
  if (t !== 'input' && t !== 'keys' && t !== 'setMode' && t !== 'history') {
    return { ok: false, error: typeof t === 'string' ? `unknown message type: ${t.slice(0, 32)}` : 'missing message type' };
  }
  if (typeof m.id !== 'string' || !m.id || m.id.length > 128) return { ok: false, error: `${t}: id must be a non-empty string` };
  const id = m.id;
  const fail = (error: string): ParseResult => ({ ok: false, error: `${t}: ${error}`, id });
  if (typeof m.pane !== 'string' || !m.pane) return fail('pane must be a pane id string');
  const pane = m.pane;
  switch (t) {
    case 'input':
      if (typeof m.text !== 'string') return fail('text must be a string');
      if (utf8.encode(m.text).length > MAX_INPUT_BYTES) return fail(`text exceeds ${MAX_INPUT_BYTES} bytes`);
      if (typeof m.submit !== 'boolean') return fail('submit must be a boolean');
      return { ok: true, msg: { t, id, pane, text: m.text, submit: m.submit } };
    case 'keys': {
      const keys = m.keys;
      if (!Array.isArray(keys) || keys.length === 0) return fail('keys must be a non-empty array');
      if (keys.length > 64) return fail('too many keys');
      for (const k of keys) if (typeof k !== 'string' || !KEY_SET.has(k)) return fail(`invalid key: ${String(k).slice(0, 16)}`);
      return { ok: true, msg: { t, id, pane, keys: keys as Key[] } };
    }
    case 'setMode':
      if (typeof m.mode !== 'string' || !MODE_SET.has(m.mode)) return fail('invalid mode');
      return { ok: true, msg: { t, id, pane, mode: m.mode as SettableMode } };
    case 'history':
      if (typeof m.lines !== 'number' || !Number.isFinite(m.lines)) return fail('lines must be a number');
      return { ok: true, msg: { t, id, pane, lines: Math.min(MAX_HISTORY_LINES, Math.max(1, Math.floor(m.lines))) } };
  }
}

export interface MockServerOptions {
  /** Start the 100 ms simulation loop (default true). Tests can pass false and call step(). */
  autoTick?: boolean;
  /** Six panes in a 3x2 window instead of four in 2x2 (`&six=1`). */
  six?: boolean;
  /** The six-pane window with its last pane (bottom right) closed (`&five=1`). */
  five?: boolean;
  /** The other Mac has almost no room for files (`&full=1`). */
  full?: boolean;
  /** File sharing is off (`&nofiles=1`). */
  nofiles?: boolean;
  /** tmux has no session (`&nopanes=1`). */
  nopanes?: boolean;
  /** Where the tunnel starts out (`&tunnel=starting`). Default up. */
  tunnel?: TunnelState;
  /** Nothing else is signed in yet, as on a first run (`&alone=1`). */
  alone?: boolean;
}

export class MockServer {
  readonly clock = new SimClock();
  private readonly recs = new Map<PaneId, PaneRec>();
  private readonly order: PaneId[] = [];
  private readonly conns = new Set<MockConn>();
  private readonly timers = new Set<Timer>();
  private readonly queues = new Map<PaneId, ((done: () => void) => void)[]>();
  private tickTimer: ReturnType<typeof setInterval> | undefined;
  private panesKey = '';
  private panes: PaneInfo[] = [];
  private pendingEvents: { pane: PaneId; kind: PaneEventKind; message?: string; at: number }[] = [];
  private downUntil = 0;
  private unauthorized = false;
  private rateLimited = false;
  /** History replies keep only this many of the newest lines, marked truncated. */
  private historyKeep?: number;
  private disposed = false;
  readonly files: MockFiles | undefined;
  readonly devices: MockDevices;

  constructor(opts: MockServerOptions = {}) {
    this.devices = new MockDevices((msg) => this.broadcast(msg), opts.tunnel ?? 'up', opts.alone === true);
    if (!opts.nofiles) this.files = new MockFiles((msg) => this.broadcast(msg), (ms, fn) => this.later(ms, fn), opts.full === true);
    const host = (pane: PaneId) => ({
      clock: this.clock,
      emit: (kind: PaneEventKind, message?: string) => {
        this.pendingEvents.push({ pane, kind, at: Date.now(), ...(message !== undefined ? { message } : {}) });
      },
    });
    const root = '/Users/dev/code/claudetrol_panel';
    // Window 0:1 as 2×2, numbered like tmux's tiled split: .1 top-left, .2 bottom-left, .3 top-right, .4 bottom-right.
    const sims: PaneSim[] = [
      new ClaudeSim({
        id: '%0', index: 1, left: 0, top: 0, cwd: root, active: true, sessionId: '7c1e0f52-5b9a-4d0e-9a51-2f3d8c4b6e10',
        topic: 'Claude control panel', mode: 'default', autoEnabled: false, tasks: PANEL_TASKS, asks: true,
        idleMs: [18_000, 24_000], wordsPerSec: 26, notifyChance: 0, start: { working: false, idleMs: 2500 },
      }, host('%0')),
      new ShellSim({ id: '%2', index: 2, left: 0, top: ROWS + 1, cwd: root, active: false, devServer: true }, host('%2')),
      new ClaudeSim({
        id: '%1', index: 3, left: COLS + 1, top: 0, cwd: '/Users/dev/code/ledger-api', active: false, sessionId: '4f2c9a1e-08d3-4b7f-b2c6-9e5a1d7f3c28',
        topic: 'Claude Code', mode: 'auto', autoEnabled: true, tasks: LEDGER_TASKS, asks: false,
        idleMs: [8_000, 15_000], wordsPerSec: 16, notifyChance: 0.35,
        start: { working: true, startedAgoMs: 34_000, atStep: 3 },
      }, host('%1')),
      new ShellSim({ id: '%3', index: 4, left: COLS + 1, top: ROWS + 1, cwd: root, active: false, devServer: false }, host('%3')),
    ];
    const left = 2 * (COLS + 1);
    if (opts.six || opts.five) {
      for (const [i, agent] of [[1, 'codex'], [3, 'agy']] as const) {
        (sims[i] as ShellSim).pose(agent);
      }
      sims.push(
        new ClaudeSim({
          id: '%4', index: 5, left, top: 0, cwd: '/Users/dev/code/meme-machine', active: false, sessionId: '9a1d7f3c-2b6e-4c5a-8f10-4e28b3a0c915',
          topic: 'Airhorn integration', mode: 'acceptEdits', autoEnabled: false, tasks: PANEL_TASKS, asks: false,
          idleMs: [20_000, 30_000], wordsPerSec: 20, notifyChance: 0, start: { working: true, startedAgoMs: 12_000, atStep: 1 },
        }, host('%4')),
      );
    }
    if (opts.six && !opts.five) {
      sims.push(
        new ClaudeSim({
          id: '%5', index: 6, left, top: ROWS + 1, cwd: '/Users/dev/code/dorito-db', active: false, sessionId: 'b30c915e-7a14-4d82-b6f1-0c5e9d2a8f47',
          topic: 'Index the doritos', mode: 'plan', autoEnabled: false, tasks: LEDGER_TASKS, asks: false,
          idleMs: [30_000, 45_000], wordsPerSec: 18, notifyChance: 0, start: { working: false, idleMs: 20_000 },
        }, host('%5')),
      );
    }
    for (const sim of opts.nopanes ? [] : sims) {
      this.recs.set(sim.id, { sim, seq: 0, key: '', lines: [] });
      this.order.push(sim.id);
    }
    this.step();
    if (opts.autoTick !== false) this.tickTimer = setInterval(() => this.step(), TICK_MS);
  }

  // ---------- simulation loop ----------

  /** Advance the scenario, re-render, and push whatever changed. */
  step(): void {
    if (this.disposed) return;
    this.clock.advance();
    if (!this.clock.paused) for (const id of this.order) this.recs.get(id)!.sim.tick();
    this.refresh();
  }

  /** Re-render panes, broadcast `panes` and events, push due screens. */
  private refresh(): void {
    for (const rec of this.recs.values()) {
      const r = rec.sim.render();
      const key = r.lines.join('\n');
      if (key !== rec.key) {
        rec.key = key;
        rec.lines = r.lines;
        rec.cursor = r.cursor;
        rec.seq++;
      }
    }
    const panes = this.order.map((id) => this.recs.get(id)!.sim.info());
    const panesKey = JSON.stringify(panes);
    if (panesKey !== this.panesKey) {
      this.panesKey = panesKey;
      this.panes = panes;
      this.broadcast({ t: 'panes', panes });
    }
    // Events after the pane list, so the list already shows the new state.
    const events = this.pendingEvents;
    this.pendingEvents = [];
    for (const e of events) this.broadcast({ t: 'event', ...e });
    const now = Date.now();
    for (const c of this.conns) {
      for (const id of new Set([...c.live, ...c.preview])) {
        const rec = this.recs.get(id);
        const last = c.sent.get(id);
        if (!rec || (last && last.seq >= rec.seq)) continue;
        if (last && now - last.at < (c.live.has(id) ? LIVE_MS : PREVIEW_MS)) continue;
        this.sendScreen(c, id);
      }
    }
  }

  private sendScreen(c: MockConn, id: PaneId): void {
    const rec = this.recs.get(id);
    if (!rec || rec.seq === 0) return;
    c.sent.set(id, { seq: rec.seq, at: Date.now() });
    this.send(c, { t: 'screen', pane: id, seq: rec.seq, lines: rec.lines, ...(rec.cursor ? { cursor: rec.cursor } : {}) });
  }

  private send(c: MockConn, msg: ServerMsg): void {
    if (c.open) c.peer.deliver(JSON.stringify(msg));
  }

  private broadcast(msg: ServerMsg): void {
    if (!this.conns.size) return;
    const json = JSON.stringify(msg);
    for (const c of this.conns) if (c.open) c.peer.deliver(json);
  }

  private later(ms: number, fn: () => void): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      if (!this.disposed) fn();
    }, ms);
    this.timers.add(t);
  }

  // ---------- transport ----------

  private isDown(): boolean {
    return Date.now() < this.downUntil;
  }

  /** GET /api/session. */
  checkSession(): Promise<SessionResult> {
    return new Promise((resolve) => {
      this.later(rand(40, 120), () => {
        if (this.isDown()) resolve({ status: 'error', error: 'Server unreachable' });
        else if (this.rateLimited) resolve({ status: 'rate_limited' });
        else if (this.unauthorized) resolve({ status: 'unauthorized' });
        else {
          const info: SessionInfo = { ok: true, serverVersion: MOCK_SERVER_VERSION, protocol: PROTOCOL_VERSION };
          resolve({ status: 'ok', info });
        }
      });
    });
  }

  /**
   * POST /api/logout (P3): ends the session, closes its sockets with 4401, then answers 204. The answer
   * lands a little after the close, as it can with the real server, so the client sees both orders.
   */
  logout(): Promise<LogoutResult> {
    return new Promise((resolve) => {
      this.later(rand(40, 120), () => {
        if (this.isDown()) {
          resolve({ status: 'error', error: 'Server unreachable' });
          return;
        }
        this.setUnauthorized(true);
        this.later(rand(0, 40), () => resolve({ status: 'ok' }));
      });
    });
  }

  /** WebSocket upgrade. null = refused (server down, the cookie is no longer valid, or rate-limited). */
  accept(peer: Peer): MockConn | null {
    if (this.disposed || this.isDown() || this.unauthorized || this.rateLimited) return null;
    const c = new MockConn(peer);
    this.conns.add(c);
    this.refresh();
    this.send(c, { t: 'hello', protocol: PROTOCOL_VERSION, serverVersion: MOCK_SERVER_VERSION, panes: this.panes, features: [...(this.files ? [FEATURE_FILES] : []), FEATURE_DEVICES] });
    if (this.files) this.send(c, this.files.snapshot());
    return c;
  }

  /** The client closed its socket. */
  release(c: MockConn): void {
    c.open = false;
    this.conns.delete(c);
  }

  receive(c: MockConn, raw: string): void {
    if (!c.open) return;
    const parsed = parseClientMessage(raw);
    if (!parsed.ok) {
      if (parsed.id !== undefined) this.ack(c, { id: parsed.id, ok: false, error: parsed.error });
      else this.send(c, { t: 'error', message: parsed.error });
      return;
    }
    const msg = parsed.msg;
    if (msg.t === 'ping') return this.send(c, { t: 'pong' });
    if (msg.t === 'subscribe') return this.subscribe(c, msg.live, msg.preview);
    if (msg.t === 'files') {
      this.later(rand(40, 160), () => {
        if (!this.files) return this.send(c, { t: 'filesReply', id: msg.id, ok: false, code: 'off', error: 'file sharing is off' });
        this.send(c, { t: 'filesReply', id: msg.id, ...this.files.handle(msg.req) });
      });
      return;
    }
    if (msg.t === 'devices') {
      this.later(rand(40, 160), () => this.send(c, { t: 'devicesReply', id: msg.id, ...this.devices.handle(msg.req) }));
      return;
    }
    if (msg.t === 'filesOffer' || msg.t === 'filesResult') return;
    const rec = this.recs.get(msg.pane);
    if (!rec) return this.ack(c, { id: msg.id, ok: false, error: 'unknown pane' });
    const sim = rec.sim;
    const { id, pane } = msg;
    switch (msg.t) {
      case 'input':
        return this.enqueue(pane, (done) => {
          this.later(rand(30, 80), () => {
            sim.typeText(sanitizeInput(msg.text));
            this.refresh();
            if (!msg.submit) { this.ack(c, { id, ok: true }); done(); return; }
            this.later(100, () => {
              sim.pressKey('Enter');
              this.refresh();
              this.ack(c, { id, ok: true });
              done();
            });
          });
        });
      case 'keys':
        return this.enqueue(pane, (done) => {
          this.later(rand(30, 80), () => {
            for (const k of msg.keys) sim.pressKey(k);
            this.refresh();
            this.ack(c, { id, ok: true });
            done();
          });
        });
      case 'setMode':
        return this.enqueue(pane, (done) => this.cycleMode(c, id, sim, msg.mode, done));
      case 'history':
        return this.enqueue(pane, (done) => {
          this.later(rand(60, 140), () => {
            const all = sim.history(msg.lines);
            const keep = this.historyKeep ?? all.length;
            const cut = keep < all.length ? { truncated: true } : {};
            this.send(c, { t: 'screen', pane, seq: rec.seq, lines: all.slice(all.length - Math.min(keep, all.length)), history: true, ...cut });
            this.ack(c, { id, ok: true });
            done();
          });
        });
    }
  }

  private ack(c: MockConn, a: Omit<AckMsg, 't'>): void {
    this.send(c, { t: 'ack', ...a });
  }

  private subscribe(c: MockConn, live: PaneId[], preview: PaneId[]): void {
    const before = new Set([...c.live, ...c.preview]);
    c.live = new Set(live);
    c.preview = new Set(preview);
    const after = new Set([...live, ...preview]);
    for (const id of before) if (!after.has(id)) c.sent.delete(id);
    for (const id of after) if (!before.has(id)) this.sendScreen(c, id);
  }

  /** Every action on a pane runs through that pane's queue, like the real server. */
  private enqueue(pane: PaneId, job: (done: () => void) => void): void {
    const q = this.queues.get(pane) ?? [];
    this.queues.set(pane, q);
    q.push(job);
    if (q.length === 1) this.runQueue(pane);
  }

  private runQueue(pane: PaneId): void {
    const q = this.queues.get(pane);
    if (!q?.length) return;
    let finished = false;
    q[0](() => {
      if (finished) return;
      finished = true;
      q.shift();
      if (q.length) this.runQueue(pane);
      else this.queues.delete(pane);
    });
  }

  /** Shift+Tab until the mode shows, ~150 ms per press (server/src/actions.ts semantics). */
  private cycleMode(c: MockConn, id: string, sim: PaneSim, target: SettableMode, done: () => void): void {
    if (!(sim instanceof ClaudeSim)) {
      this.later(40, () => {
        this.ack(c, { id, ok: false, mode: 'unknown', error: 'not a Claude pane or mode not visible' });
        done();
      });
      return;
    }
    const start = sim.mode;
    if (start === target) {
      this.later(40, () => { this.ack(c, { id, ok: true, mode: start }); done(); });
      return;
    }
    let presses = 0;
    const press = () => this.later(MODE_STEP_MS, () => {
      sim.pressKey('BTab');
      presses++;
      this.refresh();
      const cur = sim.mode;
      if (cur === target) {
        this.ack(c, { id, ok: true, mode: cur });
        done();
      } else if (cur === start || presses >= MAX_MODE_PRESSES) {
        this.ack(c, { id, ok: false, mode: cur, error: `${target} mode is not available in this Claude session` });
        done();
      } else {
        press();
      }
    });
    press();
  }

  // ---------- debug controls (window.__ctMock) ----------

  /** Drop every connection like a network loss (or close it with `code`). Clients may reconnect at once. */
  disconnect(code?: number): void {
    for (const c of [...this.conns]) {
      this.release(c);
      c.peer.drop(code);
    }
  }

  /** Server unreachable for `ms`: drops connections, refuses sockets, session checks fail. */
  down(ms: number): void {
    this.downUntil = Date.now() + Math.max(0, ms);
    this.disconnect();
  }

  truncateHistory(keep: number | false): void {
    this.historyKeep = keep === false ? undefined : Math.max(0, Math.floor(keep));
  }

  /**
   * While on, the session has ended: /api/session answers 401 and sockets are refused. Turning it on
   * closes open sockets with 4401, like a logout or idle expiry on the real server (P3).
   */
  setUnauthorized(on: boolean): void {
    this.unauthorized = on;
    if (on) this.disconnect(CLOSE_SIGNED_OUT);
  }

  /**
   * While on, /api/session answers 429 and sockets are refused: a stale cookie from an IP over the
   * failure limit (P2, P3). Turning it on drops open sockets like a server restart, so the app rechecks.
   */
  setRateLimited(on: boolean): void {
    this.rateLimited = on;
    if (on) this.disconnect();
  }

  /** Server restart: drops connections and restarts every pane's seq at 1. */
  restart(): void {
    this.disconnect();
    for (const rec of this.recs.values()) { rec.seq = 0; rec.key = ''; }
    this.refresh();
  }

  needsInput(pane: PaneId): boolean {
    const sim = this.recs.get(pane)?.sim;
    if (!(sim instanceof ClaudeSim)) return false;
    sim.forceDialog();
    this.refresh();
    return true;
  }

  setState(pane: PaneId, state: 'working' | 'idle'): boolean {
    const sim = this.recs.get(pane)?.sim;
    if (!(sim instanceof ClaudeSim)) return false;
    sim.forceState(state);
    this.refresh();
    return true;
  }

  busy(pane: PaneId, on: boolean): boolean {
    const sim = this.recs.get(pane)?.sim;
    if (!(sim instanceof ShellSim)) return false;
    sim.busy = on;
    this.refresh();
    return true;
  }

  alert(pane: PaneId, kind: ClaudeAlertKind): boolean {
    const sim = this.recs.get(pane)?.sim;
    if (!(sim instanceof ClaudeSim)) return false;
    sim.forceAlert(kind);
    this.refresh();
    return true;
  }

  speed(factor: number): void {
    if (Number.isFinite(factor) && factor > 0) this.clock.speed = factor;
  }

  pause(): void {
    this.clock.paused = true;
  }

  resume(): void {
    this.clock.paused = false;
  }

  connections(): number {
    return this.conns.size;
  }

  /** Stop every timer (tests). */
  dispose(): void {
    this.disposed = true;
    if (this.tickTimer !== undefined) clearInterval(this.tickTimer);
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.disconnect();
  }
}
