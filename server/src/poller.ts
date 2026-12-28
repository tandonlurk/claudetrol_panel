// Pane store + poller (A1): tmux topology, per-pane screen captures, status merge with hooks.
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { hostname } from 'node:os';
import { basename } from 'node:path';
import type { PaneEventKind } from '@claudetrol/shared';
import { detectKind, agentBusy, isOtherAgent, otherAgent, parseStatus, stripAnsi, titleLooksLikeClaude } from './status.js';
import type {
  Capture, ClaudeMode, ClaudeState, HookEvent, PaneEvent, PaneId, PaneInfo, PaneKind, PaneStore, PaneStoreOptions,
  RawPane, ScreenSnapshot, ScreenStatus, TmuxClient,
} from './types.js';

const DEFAULT_INTERVALS = { live: 200, preview: 1000, background: 3000, topology: 2000 };
/**
 * A screen that confidently shows idle Claude clears hook-derived 'working'/'needs_input' once it was
 * captured this long after the hook. Claude fires no Stop hook when the user interrupts (Esc) or
 * declines a permission, so without this the hook state would stick until the next turn ends.
 */
const HOOK_GRACE_MS = 1500;
const PERMISSION_RE = /permission|approv/i;
/**
 * Largest live screen, in bytes of JSON. Only a pathological pane gets there: coloured per cell, 300x90 is about
 * 1.4 MB and 500x150 about 3.8 MB, but per-cell hyperlinks reach 8 MB at 200x50.
 */
export const MAX_SCREEN_BYTES = 4 * 1024 * 1024;

/**
 * Keeps the newest lines that fit in `maxBytes` of JSON and moves the cursor up with them. A newest line that is
 * too big on its own goes as plain text, cut to its end, so the screen is never empty.
 */
export function capScreen(cap: Capture, maxBytes = MAX_SCREEN_BYTES): Capture {
  const { lines, cursor } = cap;
  // JSON is at most 6 bytes per UTF-16 unit: an ordinary screen needs no measuring.
  if (lines.reduce((n, l) => n + l.length * 6 + 3, 2) <= maxBytes) return cap;
  const cost = (l: string): number => Buffer.byteLength(JSON.stringify(l)) + 1;
  let size = 1; // the brackets, less the first line's comma
  let start = lines.length;
  while (start > 0 && size + cost(lines[start - 1]!) <= maxBytes) size += cost(lines[--start]!);
  if (start === 0) return cap;
  let kept = lines.slice(start);
  if (!kept.length) {
    let plain = stripAnsi(lines[--start]!);
    if (cost(plain) + 1 > maxBytes) {
      plain = plain.slice(-Math.max(1, Math.floor((maxBytes - 5) / 6)));
      if (/^[\udc00-\udfff]/.test(plain)) plain = plain.slice(1); // half a surrogate pair
    }
    kept = [plain];
  }
  const y = cursor ? cursor.y - start : -1;
  return { lines: kept, truncated: true, ...(cursor && y >= 0 ? { cursor: { x: cursor.x, y } } : {}) };
}

interface PaneRec {
  raw: RawPane;
  baseKind: PaneKind;           // detectKind(raw)
  seq: number;
  hash?: string;
  snapshot?: ScreenSnapshot;
  parsed?: ScreenStatus;        // status of the latest capture
  status?: ScreenStatus;        // accepted status (a change needs two captures in a row to agree)
  candidate?: ScreenStatus;     // changed status awaiting confirmation
  knownMode?: ClaudeMode;       // last mode the screen showed (dialogs hide the status line)
  state?: ClaudeState;          // last merged state, for transition events
  inFlight?: Promise<ScreenSnapshot | undefined>;
  lastPollAt: number;           // start time of the last capture
  busy?: boolean;               // P13: codex/agy turn running
  idleSeen?: boolean;           // P13: one idle capture since busy
  confirmTimer?: NodeJS.Timeout;
}

interface HookRec {
  active: boolean;              // a hook arrived and no SessionEnd since
  seen: boolean;                // any hook ever arrived for this pane
  sessionId?: string;
  lastEventAt?: number;
  turnActive: boolean;          // UserPromptSubmit .. Stop
  turnAt: number;
  permission: boolean;          // permission/approval Notification .. UserPromptSubmit/Stop/screen working
  permissionAt: number;
}

interface Interest { live: Set<PaneId>; preview: Set<PaneId> }

const sameStatus = (a: ScreenStatus, b: ScreenStatus): boolean =>
  a.state === b.state && a.mode === b.mode && a.looksLikeClaude === b.looksLikeClaude
  && a.alert?.kind === b.alert?.kind && a.alert?.text === b.alert?.text;

function hostNames(): Set<string> {
  const h = hostname();
  return new Set([h, h.replace(/\.local$/i, ''), h.split('.')[0]].filter(Boolean));
}

class PaneStoreImpl extends EventEmitter implements PaneStore {
  private readonly tmux: TmuxClient;
  private readonly iv: typeof DEFAULT_INTERVALS;
  private readonly tickMs: number;
  private readonly confirmMs: number;
  private readonly hosts = hostNames();
  private readonly panes = new Map<PaneId, PaneRec>();
  private readonly hooks = new Map<PaneId, HookRec>();
  private readonly clients = new Map<string, Interest>();
  private order: PaneId[] = [];
  private panesList: PaneInfo[] = [];
  private panesJson = '';
  private topoInFlight?: Promise<void>;
  /** While a topology refresh is applying, 'panes' is held back: new panes would show without a status. */
  private topoBusy = false;
  private topoTimer?: NodeJS.Timeout;
  private tickTimer?: NodeJS.Timeout;
  private running = false;
  private stopped = false;

  constructor(opts: PaneStoreOptions) {
    super();
    this.tmux = opts.tmux;
    this.iv = { ...DEFAULT_INTERVALS, ...stripUndefined(opts.intervals ?? {}) };
    this.tickMs = Math.max(5, Math.min(this.iv.live, this.iv.preview, this.iv.background));
    this.confirmMs = Math.max(5, Math.min(100, Math.floor(this.iv.live / 2)));
  }

  // ---------- lifecycle ----------

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.stopped = false;
    await this.refreshTopology();
    if (!this.running) return; // stopped while starting
    this.topoTimer = setInterval(() => { void this.refreshTopology(); }, this.iv.topology);
    this.tickTimer = setInterval(() => this.tick(), this.tickMs);
  }

  stop(): void {
    this.running = false;
    this.stopped = true;
    clearInterval(this.topoTimer);
    clearInterval(this.tickTimer);
    this.topoTimer = this.tickTimer = undefined;
    for (const rec of this.panes.values()) this.clearConfirm(rec);
  }

  // ---------- queries ----------

  getPanes(): PaneInfo[] {
    return this.panesList;
  }

  getScreen(pane: PaneId): ScreenSnapshot | undefined {
    return this.panes.get(pane)?.snapshot;
  }

  hasPane(pane: PaneId): boolean {
    return this.panes.has(pane);
  }

  // ---------- interest ----------

  setInterest(clientId: string, live: PaneId[], preview: PaneId[]): void {
    this.clients.set(clientId, { live: new Set(live), preview: new Set(preview) });
    // Panes that just gained interest may not have been polled for a while (idle shells): capture now.
    const now = Date.now();
    for (const id of new Set([...live, ...preview])) {
      const rec = this.panes.get(id);
      if (rec && !rec.inFlight && now - rec.lastPollAt >= this.rateFor(rec)) void this.poll(rec);
    }
  }

  removeClient(clientId: string): void {
    this.clients.delete(clientId);
  }

  /** Poll period for a pane: fastest client interest; background for Claude-ish panes; else never. */
  private rateFor(rec: PaneRec): number {
    const id = rec.raw.id;
    let rate = Infinity;
    for (const c of this.clients.values()) {
      if (c.live.has(id)) rate = Math.min(rate, this.iv.live);
      else if (c.preview.has(id)) rate = Math.min(rate, this.iv.preview);
    }
    const claudeTitle = titleLooksLikeClaude(rec.raw.title) && !isOtherAgent(rec.raw.command);
    if (rate === Infinity && (this.kindOf(rec) === 'claude' || claudeTitle || otherAgent(rec.raw.command))) {
      rate = this.iv.background;
    }
    return rate;
  }

  // ---------- polling ----------

  private tick(): void {
    if (!this.running) return;
    const now = Date.now();
    for (const rec of this.panes.values()) {
      if (rec.inFlight) continue;
      if (now - rec.lastPollAt >= this.rateFor(rec) - this.tickMs / 2) void this.poll(rec);
    }
  }

  async refresh(pane: PaneId): Promise<ScreenSnapshot | undefined> {
    const rec = this.panes.get(pane);
    if (!rec) return undefined;
    // A capture already in flight may have started before the caller's input; wait, then capture again.
    while (rec.inFlight) await rec.inFlight.catch(() => undefined);
    if (this.panes.get(pane) !== rec) return undefined;
    return this.poll(rec);
  }

  /** One capture at a time per pane; concurrent callers share the in-flight one. */
  private poll(rec: PaneRec): Promise<ScreenSnapshot | undefined> {
    if (rec.inFlight) return rec.inFlight;
    const p = this.capture(rec).catch(() => rec.snapshot).finally(() => {
      if (rec.inFlight === p) rec.inFlight = undefined;
    });
    rec.inFlight = p;
    return p;
  }

  private async capture(rec: PaneRec): Promise<ScreenSnapshot | undefined> {
    const id = rec.raw.id;
    const startedAt = Date.now();
    rec.lastPollAt = startedAt;
    let screen: Capture;
    try {
      screen = capScreen(await this.tmux.capture(id, { ansi: true }));
    } catch {
      return rec.snapshot; // pane vanished (or tmux hiccup): topology refresh drops it
    }
    if (this.panes.get(id) !== rec) return undefined; // removed while capturing

    const { lines, cursor, truncated } = screen;
    const hash = createHash('sha1').update(lines.join('\n') + (truncated ? '\n\0cut' : '')).digest('base64');
    if (hash !== rec.hash || !rec.parsed) {
      rec.hash = hash;
      rec.parsed = parseStatus(lines.map(stripAnsi));
      rec.seq += 1;
      rec.snapshot = { pane: id, seq: rec.seq, lines, ...(cursor ? { cursor } : {}), ...(truncated ? { truncated } : {}) };
      this.emit('screen', rec.snapshot);
    }
    this.acceptBusy(rec, lines);
    this.acceptStatus(rec, rec.parsed, startedAt);
    return rec.snapshot;
  }

  /**
   * Debounce: a status that differs from the accepted one is only accepted once the next capture agrees,
   * so a half-redrawn frame can't fire a spurious 'stopped'/'needs_input'. A quick confirm capture is scheduled.
   */
  private acceptStatus(rec: PaneRec, parsed: ScreenStatus, capturedAt: number): void {
    const prev = rec.status;
    if (!prev) {
      rec.status = parsed;
    } else if (sameStatus(parsed, prev)) {
      rec.candidate = undefined;
    } else if (rec.candidate && sameStatus(parsed, rec.candidate)) {
      rec.status = parsed;
      rec.candidate = undefined;
    } else {
      rec.candidate = parsed;
      this.scheduleConfirm(rec);
    }
    const status = rec.status as ScreenStatus;
    const changed = status !== prev;
    if (status.mode !== 'unknown') rec.knownMode = status.mode;

    const id = rec.raw.id;
    const h = this.hooks.get(id);
    if (h) {
      // "until ... a screen change to working"
      if (changed && status.state === 'working' && capturedAt >= h.permissionAt) h.permission = false;
      // Confident idle (prompt box / status line visible): stale hook state from an interrupt or a declined prompt.
      if (!rec.candidate && status.state === 'idle' && status.looksLikeClaude && status.mode !== 'unknown') {
        if (h.turnActive && capturedAt - h.turnAt >= HOOK_GRACE_MS) h.turnActive = false;
        if (h.permission && capturedAt - h.permissionAt >= HOOK_GRACE_MS) h.permission = false;
      }
    }
    if (changed && prev && prev.state === 'working' && status.state === 'idle' && !h?.seen
      && this.kindOf(rec) === 'claude') {
      this.emitEvent(id, 'stopped');
    }
    this.updateState(rec);
    this.emitPanesIfChanged();
  }

  /** P13. Busy shows at once; idle needs a second capture, so a half-drawn frame can't end the turn. */
  private acceptBusy(rec: PaneRec, lines: string[]): void {
    const agent = otherAgent(rec.raw.command);
    if (!agent) {
      rec.busy = rec.idleSeen = undefined;
    } else if (agentBusy(agent, lines.map(stripAnsi))) {
      rec.busy = true;
      rec.idleSeen = false;
    } else if (rec.busy && !rec.idleSeen) {
      rec.idleSeen = true;
      this.scheduleConfirm(rec);
    } else {
      rec.busy = false;
    }
  }

  private scheduleConfirm(rec: PaneRec): void {
    if (rec.confirmTimer || this.stopped) return;
    rec.confirmTimer = setTimeout(() => {
      rec.confirmTimer = undefined;
      if (!this.stopped && this.panes.get(rec.raw.id) === rec) void this.poll(rec);
    }, this.confirmMs);
  }

  // ---------- status merge ----------

  private kindOf(rec: PaneRec): PaneKind {
    // Keys go to the foreground program. A Claude it started (hooks) or text on its screen doesn't change that.
    if (isOtherAgent(rec.raw.command)) return rec.baseKind;
    if (rec.baseKind === 'claude') return 'claude';
    if (this.hooks.get(rec.raw.id)?.active) return 'claude';
    if (rec.status?.looksLikeClaude) return 'claude';
    return rec.baseKind;
  }

  private mergedState(rec: PaneRec): ClaudeState {
    const s = rec.status?.state;
    if (s === 'working' || s === 'needs_input') return s;
    const h = this.hooks.get(rec.raw.id);
    if (h?.permission) return 'needs_input';
    if (h?.turnActive) return 'working';
    return rec.status ? 'idle' : 'unknown';
  }

  private mergedMode(rec: PaneRec): ClaudeMode {
    const m = rec.status?.mode ?? 'unknown';
    return m === 'unknown' ? rec.knownMode ?? 'unknown' : m;
  }

  private emitEvent(pane: PaneId, kind: PaneEventKind, message?: string, at = Date.now()): void {
    const ev: PaneEvent = message ? { pane, kind, message, at } : { pane, kind, at };
    this.emit('event', ev);
  }

  /** Recompute the merged state and emit 'needs_input' on a transition into it. */
  private updateState(rec: PaneRec, message?: string, at?: number): void {
    const state = this.kindOf(rec) === 'claude' ? this.mergedState(rec) : undefined;
    if (state === 'needs_input' && rec.state !== 'needs_input') {
      this.emitEvent(rec.raw.id, 'needs_input', message, at);
    }
    rec.state = state;
  }

  applyHook(ev: HookEvent): void {
    let h = this.hooks.get(ev.pane);
    if (!h) {
      h = { active: false, seen: false, turnActive: false, turnAt: 0, permission: false, permissionAt: 0 };
      this.hooks.set(ev.pane, h);
    }
    h.seen = true;
    h.lastEventAt = ev.at;
    if (ev.sessionId) h.sessionId = ev.sessionId;
    const rec = this.panes.get(ev.pane);
    let needsInputMessage: string | undefined;

    switch (ev.event) {
      case 'SessionStart':
        h.active = true;
        h.turnActive = false;
        h.permission = false;
        break;
      case 'UserPromptSubmit':
        h.active = true;
        h.turnActive = true;
        h.turnAt = ev.at;
        h.permission = false;
        break;
      case 'Notification':
        h.active = true;
        if (PERMISSION_RE.test(ev.message ?? '')) {
          h.permission = true;
          h.permissionAt = ev.at;
          needsInputMessage = ev.message;
        } else if (rec) {
          this.emitEvent(ev.pane, 'notification', ev.message, ev.at);
        }
        break;
      case 'Stop':
        h.active = true;
        h.turnActive = false;
        h.permission = false;
        if (rec) this.emitEvent(ev.pane, 'stopped', undefined, ev.at);
        break;
      case 'SessionEnd':
        h.active = false;
        h.turnActive = false;
        h.permission = false;
        h.sessionId = undefined;
        break;
    }

    if (!rec) return; // not (yet) in the topology; the hook state is kept for when it shows up
    this.updateState(rec, needsInputMessage, ev.at);
    this.emitPanesIfChanged();
    // Pick up the screen change that usually accompanies a hook.
    if (this.running) void this.poll(rec);
  }

  // ---------- topology ----------

  private refreshTopology(): Promise<void> {
    if (!this.topoInFlight) {
      this.topoInFlight = this.doRefreshTopology().finally(() => { this.topoInFlight = undefined; });
    }
    return this.topoInFlight;
  }

  private async doRefreshTopology(): Promise<void> {
    let raws: RawPane[];
    try {
      raws = await this.tmux.listPanes();
    } catch {
      return; // transient tmux error: keep the current view
    }
    this.topoBusy = true;
    try {
      await this.applyTopology(raws);
    } finally {
      this.topoBusy = false;
    }
    this.emitPanesIfChanged();
  }

  private async applyTopology(raws: RawPane[]): Promise<void> {
    const seen = new Set<PaneId>();
    const fresh: PaneRec[] = [];
    for (const raw of raws) {
      seen.add(raw.id);
      const rec = this.panes.get(raw.id);
      if (rec && rec.raw.pid === raw.pid) {
        rec.raw = raw;
        rec.baseKind = detectKind(raw);
      } else {
        // New pane, or the same id with a new process (respawn / restarted tmux server): start over,
        // but keep seq increasing so clients don't drop the new screens as stale.
        if (rec) {
          this.clearConfirm(rec);
          this.hooks.delete(raw.id);
        }
        const created: PaneRec = { raw, baseKind: detectKind(raw), seq: rec?.seq ?? 0, lastPollAt: 0 };
        this.panes.set(raw.id, created);
        fresh.push(created);
      }
    }
    for (const [id, rec] of this.panes) {
      if (seen.has(id)) continue;
      this.clearConfirm(rec);
      this.panes.delete(id);
      this.hooks.delete(id);
    }
    // Hook state for panes we never saw (e.g. another tmux server): forget after a minute.
    const now = Date.now();
    for (const [id, h] of this.hooks) {
      if (!this.panes.has(id) && now - (h.lastEventAt ?? 0) > 60_000) this.hooks.delete(id);
    }
    this.order = raws.map((r) => r.id);

    // Capture new panes we'd poll anyway before announcing them, so they arrive with a status.
    await Promise.all(fresh.filter((r) => this.rateFor(r) < Infinity).map((r) => this.poll(r)));
    for (const rec of this.panes.values()) {
      if (this.kindOf(rec) !== 'claude') rec.knownMode = undefined;
      this.updateState(rec);
    }
  }

  // ---------- panes list ----------

  private paneInfo(rec: PaneRec): PaneInfo {
    const r = rec.raw;
    const kind = this.kindOf(rec);
    const title = r.title && !this.hosts.has(r.title)
      ? r.title
      : r.cwd ? `${r.command} · ${basename(r.cwd)}` : r.command;
    const info: PaneInfo = {
      id: r.id,
      target: `${r.session}:${r.window}.${r.index}`,
      session: r.session,
      window: r.window,
      index: r.index,
      title,
      cwd: r.cwd,
      command: r.command,
      kind,
      cols: r.cols,
      rows: r.rows,
      active: r.active,
      // In a zoomed window one pane covers the others, whose positions are still those of the hidden layout, so
      // the rectangles would overlap. Without positions the web app draws the window's panes as a grid (F36).
      ...(r.zoomed ? {} : { left: r.left, top: r.top }),
      windowActive: r.windowActive,
    };
    const other = otherAgent(r.command);
    if (other) {
      info.agent = other;
      info.busy = rec.busy ?? false;
    }
    if (kind === 'claude') {
      const h = this.hooks.get(r.id);
      const state = this.mergedState(rec);
      info.claude = { state, mode: this.mergedMode(rec) };
      // The screen's alert only goes out with the state it was read with (idle, or needs_input on the limit
      // dialog). Hooks can say a turn is active, or that a permission prompt is open, while the screen still
      // shows the last turn's alert; then it is stale, and a prompt must not look like an error (F30).
      if (rec.status?.alert && state === rec.status.state) info.claude.alert = rec.status.alert;
      if (h?.active && h.sessionId) info.claude.sessionId = h.sessionId;
      if (h?.lastEventAt !== undefined) info.claude.lastEventAt = h.lastEventAt;
    }
    return info;
  }

  private emitPanesIfChanged(): void {
    if (this.topoBusy) return;
    const list: PaneInfo[] = [];
    for (const id of this.order) {
      const rec = this.panes.get(id);
      if (rec) list.push(this.paneInfo(rec));
    }
    const json = JSON.stringify(list);
    if (json === this.panesJson) return;
    this.panesJson = json;
    this.panesList = list;
    this.emit('panes', list);
  }

  private clearConfirm(rec: PaneRec): void {
    if (rec.confirmTimer) clearTimeout(rec.confirmTimer);
    rec.confirmTimer = undefined;
  }
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

export function createPaneStore(opts: PaneStoreOptions): PaneStore {
  return new PaneStoreImpl(opts);
}
