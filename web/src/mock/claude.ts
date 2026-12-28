// A fake Claude Code session: transcript, spinner, prompt box, status line and permission dialogs,
// rendered with the same ANSI codes and layout as Claude Code 2.x (see docs/PROTOCOL.md).
import type { ClaudeAlert, ClaudeAlertKind, ClaudeMode, ClaudeState, Key, PaneInfo } from '@claudetrol/shared';
import { C, bold, chunk, fg, fitRows, grey, pick, rand, strip, trimTrailingBlank, width, wrapWords } from './ansi';
import {
  DONE_VERBS, PANEL_TASKS, SPINNER_VERBS, claudeHeader, diffLines, replySteps, updateResult,
  type AskSpec, type Step, type Task,
} from './content';
import { COLS, ROWS, capBuffer, type PaneBase, type PaneSim, type Rendered, type SimHost } from './sim';

export interface ClaudeConfig extends PaneBase {
  sessionId: string;
  topic: string;
  mode: ClaudeMode;
  /** auto appears in the Shift+Tab cycle only when enabled on this instance. */
  autoEnabled: boolean;
  tasks: Task[];
  /** Tasks stop at their `ask` step for a permission dialog (%0), or never ask (%1). */
  asks: boolean;
  /** Idle gap before the next task starts on its own (sim ms). */
  idleMs: [number, number];
  /** Streaming speed of Claude's messages. */
  wordsPerSec: number;
  /** Chance that a finished turn is followed by an idle notification. */
  notifyChance: number;
  /** Initial scenario: working mid-task, or idle until the first task starts. */
  start: { working: true; startedAgoMs: number; atStep: number } | { working: false; idleMs: number };
}

type DialogKind = 'bash' | 'edit' | 'plan';

interface Dialog {
  kind: DialogKind;
  sel: number;
  spec: AskSpec;
  openedAt: number;
  notified: boolean;
}

interface Turn {
  startedAt: number;
  verb: string;
  tokens: number;
  steps: Step[];
  i: number;
  stepStart: number;
  lastTick: number;
  /** Words of the current `say` step streamed so far. */
  shown: number;
  ask: AskSpec;
}

const ALERT_TEXT: Record<Exclude<ClaudeAlertKind, 'interrupted'>, string> = {
  limit: 'Claude usage limit reached. Your limit will reset at 6pm (America/New_York).',
  api_error: 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
};
const DEFAULT_ASK: AskSpec = PANEL_TASKS[0].ask!;
const SPINNER = ['·', '✢', '✳', '✶', '✻', '✽', '✻', '✶', '✳', '✢'];
const RULE = fg(C.rule, '─'.repeat(COLS));
const DASHES = grey('╌'.repeat(COLS));
const NOTIFY_AFTER_MS = 30_000;

const fmtDuration = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
};
const fmtTokens = (n: number): string => (n < 1000 ? String(Math.round(n)) : `${(n / 1000).toFixed(1)}k`);
const truncate = (s: string, n: number): string => ([...s].length > n ? `${[...s].slice(0, n - 1).join('')}…` : s);
const words = (text: string): string[] => text.split(' ');

function sayBlock(text: string): string[] {
  const out: string[] = [];
  let first = true;
  for (const para of text.split('\n')) {
    if (para.trim() === '') { out.push(''); continue; }
    for (const line of wrapWords(para, COLS - 2)) {
      out.push(first ? `${grey('⏺')} ${line}` : `  ${line}`);
      first = false;
    }
  }
  return out;
}

function toolLine(step: { name: string; arg: string }, color: number): string {
  return `${fg(color, '⏺')} ${bold(step.name)}(${truncate(step.arg, COLS - step.name.length - 6)})`;
}

function results(lines: string[]): string[] {
  return lines.map((r, i) => (i === 0 ? `  ${grey('⎿')}  ${r}` : `     ${r}`));
}

const toolDone = (step: { name: string; arg: string; result: string[] }): string[] =>
  [toolLine(step, C.green), ...results(step.result)];

function userBlock(text: string): string[] {
  const out: string[] = [];
  text.split('\n').forEach((line, i) => {
    chunk(line, COLS - 2).forEach((c, j) => out.push(grey(`${i === 0 && j === 0 ? '❯' : ' '} ${c}`)));
  });
  return out;
}

export class ClaudeSim implements PaneSim {
  readonly id: string;
  mode: ClaudeMode;
  private readonly cfg: ClaudeConfig;
  private readonly host: SimHost;
  private transcript: string[] = [];
  private prompt = '';
  private topic: string;
  private turn: Turn | null = null;
  private dialog: Dialog | null = null;
  private idleUntil = Infinity;
  private taskIdx = 0;
  private lastEventAt = Date.now();
  private notifyAt: number | undefined;
  /** Why the last turn ended badly (red). Cleared when the next turn starts. */
  private alert: ClaudeAlert | undefined;

  constructor(cfg: ClaudeConfig, host: SimHost) {
    this.cfg = cfg;
    this.host = host;
    this.id = cfg.id;
    this.mode = cfg.mode;
    this.topic = cfg.topic;
    this.seed();
    const now = host.clock.now();
    if (cfg.start.working) {
      this.startTask(now, true);
      const t = this.turn!;
      t.startedAt = now - cfg.start.startedAgoMs;
      t.tokens = cfg.start.startedAgoMs * 0.04;
      for (let i = 0; i < cfg.start.atStep && i < t.steps.length; i++) this.completeStep(t);
    } else {
      this.idleUntil = now + cfg.start.idleMs;
    }
  }

  get state(): ClaudeState {
    return this.dialog ? 'needs_input' : this.turn ? 'working' : 'idle';
  }

  info(): PaneInfo {
    const { cfg } = this;
    const state = this.state;
    const glyph = state === 'working' ? (Math.floor(this.host.clock.now() / 1000) % 2 ? '⠐' : '⠂') : '✳';
    return {
      id: cfg.id,
      target: `0:1.${cfg.index}`,
      session: '0',
      window: 1,
      index: cfg.index,
      title: `${glyph} ${this.topic}`,
      cwd: cfg.cwd,
      command: '2.1.37',
      kind: 'claude',
      cols: COLS,
      rows: ROWS,
      left: cfg.left,
      top: cfg.top,
      windowActive: true,
      active: cfg.active,
      claude: {
        state, mode: this.mode, sessionId: cfg.sessionId, lastEventAt: this.lastEventAt,
        ...(state !== 'working' && this.alert ? { alert: this.alert } : {}),
      },
    };
  }

  // ---------- scenario ----------

  tick(): void {
    const now = this.host.clock.now();
    if (this.dialog) {
      if (!this.dialog.notified && now - this.dialog.openedAt > NOTIFY_AFTER_MS) {
        this.dialog.notified = true;
        this.host.emit('notification', 'Claude is waiting for your input');
      }
      return;
    }
    if (this.notifyAt !== undefined && now >= this.notifyAt) {
      this.notifyAt = undefined;
      if (!this.turn) this.host.emit('notification', 'Claude is waiting for your input');
    }
    if (!this.turn) {
      if (now < this.idleUntil) return;
      // Someone is typing in the prompt box: don't start a task on top of it.
      if (this.prompt) this.idleUntil = now + 10_000;
      else this.startTask(now, false);
      return;
    }
    this.advance(now);
  }

  private startTask(now: number, keepTopic: boolean): void {
    const task = this.cfg.tasks[this.taskIdx++ % this.cfg.tasks.length];
    if (!keepTopic) this.topic = task.topic;
    this.commit(userBlock(task.prompt));
    const steps = this.cfg.asks ? task.steps : task.steps.filter((s) => s.k !== 'ask');
    this.beginTurn(now, steps, task.ask ?? DEFAULT_ASK);
  }

  private beginTurn(now: number, steps: Step[], ask: AskSpec): void {
    this.alert = undefined;
    this.turn = {
      startedAt: now, verb: pick(SPINNER_VERBS), tokens: 0, steps: [...steps], i: 0,
      stepStart: now, lastTick: now, shown: 0, ask,
    };
    this.notifyAt = undefined;
    this.lastEventAt = Date.now();
  }

  private advance(now: number): void {
    const t = this.turn!;
    t.tokens += Math.max(0, now - t.lastTick) * 0.03;
    t.lastTick = now;
    for (let guard = 0; guard < 50 && this.turn === t && !this.dialog; guard++) {
      const step = t.steps[t.i];
      if (!step) { this.finishTurn(now); return; }
      const elapsed = now - t.stepStart;
      if (step.k === 'ask') { this.openDialog(now); return; }
      if (step.k === 'think' || step.k === 'tool') {
        if (elapsed < step.ms) return;
      } else {
        const total = words(step.text).length;
        const shown = Math.min(total, Math.floor((elapsed / 1000) * this.cfg.wordsPerSec));
        if (shown > t.shown) { t.tokens += (shown - t.shown) * 1.4; t.shown = shown; }
        if (shown < total) return;
      }
      this.completeStep(t);
      t.stepStart = now;
    }
  }

  /** Finish the current step at once and commit its output. */
  private completeStep(t: Turn): void {
    const step = t.steps[t.i];
    if (!step || step.k === 'ask') return;
    if (step.k === 'say') this.commit(sayBlock(step.text));
    if (step.k === 'tool') { this.commit(toolDone(step)); t.tokens += 90; }
    t.i++;
    t.shown = 0;
  }

  private finishTurn(now: number): void {
    const t = this.turn!;
    this.turn = null;
    this.commit([grey(`✻ ${pick(DONE_VERBS)} for ${fmtDuration(now - t.startedAt)}`)]);
    this.idleUntil = now + rand(...this.cfg.idleMs);
    this.lastEventAt = Date.now();
    this.host.emit('stopped');
    if (Math.random() < this.cfg.notifyChance) this.notifyAt = now + rand(5000, 9000);
  }

  private endTurnQuietly(now: number): void {
    this.turn = null;
    this.dialog = null;
    this.idleUntil = now + rand(...this.cfg.idleMs);
    this.lastEventAt = Date.now();
  }

  private openDialog(now: number): void {
    const t = this.turn!;
    const kind: DialogKind = this.mode === 'plan' ? 'plan'
      : this.mode === 'acceptEdits' ? 'bash'
      : Math.random() < 0.5 ? 'edit' : 'bash';
    this.dialog = { kind, sel: 0, spec: t.ask, openedAt: now, notified: false };
    this.lastEventAt = Date.now();
    const message = kind === 'plan' ? 'Claude needs your approval for the plan'
      : `Claude needs your permission to use ${kind === 'edit' ? 'Edit' : 'Bash'}`;
    this.host.emit('needs_input', message);
  }

  private resolveDialog(choice: number): void {
    const d = this.dialog;
    const t = this.turn;
    if (!d || !t) return;
    const now = this.host.clock.now();
    this.dialog = null;
    this.lastEventAt = Date.now();
    const s = d.spec;
    if (choice === 3) {
      const head = d.kind === 'bash' ? toolLine({ name: 'Bash', arg: s.bash.cmd }, C.grey)
        : d.kind === 'edit' ? toolLine({ name: 'Update', arg: s.edit.file }, C.grey)
        : `${grey('⏺')} ${bold("Claude's plan")}`;
      this.commit([head, ...results([fg(C.red, 'Tell Claude what to do differently')])]);
      this.endTurnQuietly(now);
      return;
    }
    if (d.kind === 'bash') this.commit(toolDone({ name: 'Bash', arg: s.bash.cmd, result: s.bash.output }));
    if (d.kind === 'edit') {
      this.commit(toolDone({ name: 'Update', arg: s.edit.file, result: updateResult(s.edit.file, s.edit.diff) }));
      if (choice === 2 && this.mode === 'default') this.mode = 'acceptEdits';
    }
    if (d.kind === 'plan') {
      this.commit([`${fg(C.green, '⏺')} User approved Claude's plan:`, ...results(s.plan)]);
      this.mode = choice === 1 ? 'acceptEdits' : 'default';
    }
    t.i++;
    t.shown = 0;
    t.stepStart = now;
    t.lastTick = now;
  }

  private interrupt(now: number): void {
    const t = this.turn;
    if (!t) return;
    const step = t.steps[t.i];
    if (step?.k === 'say' && t.shown > 0) this.commit(sayBlock(words(step.text).slice(0, t.shown).join(' ')));
    if (step?.k === 'tool') this.commit([toolLine(step, C.grey)]);
    this.commit(results([fg(C.red, 'Interrupted by user')]), true);
    this.alert = { kind: 'interrupted', text: 'Interrupted by user' };
    this.endTurnQuietly(now);
  }

  private submit(now: number): void {
    const text = this.prompt;
    if (!text.trim()) return;
    this.prompt = '';
    this.commit(userBlock(text));
    const steps = replySteps(text);
    const t = this.turn;
    if (t) {
      // A message sent mid-turn is picked up after the current step.
      t.steps = [...t.steps.slice(0, t.i + 1), ...steps];
    } else {
      this.beginTurn(now, steps, DEFAULT_ASK);
    }
  }

  private cycleMode(): void {
    const order: ClaudeMode[] = ['default', 'acceptEdits', 'plan', ...(this.cfg.autoEnabled ? ['auto' as const] : [])];
    this.mode = order[(order.indexOf(this.mode) + 1) % order.length];
  }

  private commit(lines: string[], attach = false): void {
    const last = this.transcript[this.transcript.length - 1];
    if (!attach && last !== undefined && strip(last).trim() !== '') this.transcript.push('');
    this.transcript.push(...lines);
    capBuffer(this.transcript);
  }

  private seed(): void {
    this.transcript.push(...claudeHeader(this.cfg.cwd));
    const tasks = this.cfg.tasks;
    for (let k = 0; this.transcript.length < 320; k++) {
      const task = tasks[(k + 1) % tasks.length];
      this.commit(userBlock(task.prompt));
      for (const s of task.steps) {
        if (s.k === 'say') this.commit(sayBlock(s.text));
        else if (s.k === 'tool') this.commit(toolDone(s));
        else if (s.k === 'ask' && task.ask) {
          this.commit(toolDone({ name: 'Update', arg: task.ask.edit.file, result: updateResult(task.ask.edit.file, task.ask.edit.diff) }));
        }
      }
      this.commit([grey(`✻ ${pick(DONE_VERBS)} for ${fmtDuration(rand(25_000, 240_000))}`)]);
    }
  }

  // ---------- input ----------

  typeText(text: string): void {
    if (this.dialog) {
      const t = text.trim();
      if (t === '1' || t === '2' || t === '3') this.resolveDialog(Number(t));
      return;
    }
    this.prompt += text.replace(/\r\n?/g, '\n');
  }

  pressKey(key: Key): void {
    const now = this.host.clock.now();
    if (this.dialog) {
      switch (key) {
        case 'Up': this.dialog.sel = Math.max(0, this.dialog.sel - 1); return;
        case 'Down': this.dialog.sel = Math.min(2, this.dialog.sel + 1); return;
        case 'Enter': this.resolveDialog(this.dialog.sel + 1); return;
        case '1': case '2': case '3': this.resolveDialog(Number(key)); return;
        case 'Escape': case 'C-c': this.resolveDialog(3); return;
        case 'BTab': this.cycleMode(); return;
        default: return;
      }
    }
    switch (key) {
      case 'Enter': this.submit(now); return;
      case 'Escape': this.interrupt(now); return;
      case 'C-c':
        if (this.prompt) this.prompt = '';
        else this.interrupt(now);
        return;
      case 'BTab': this.cycleMode(); return;
      case 'BSpace': this.prompt = [...this.prompt].slice(0, -1).join(''); return;
      case 'Space': this.prompt += ' '; return;
      case 'Tab': case 'Up': case 'Down': case 'Left': case 'Right': case 'C-d': return;
      default: this.prompt += key; // 1 2 3 y n
    }
  }

  // ---------- debug (window.__ctMock) ----------

  forceDialog(): void {
    if (this.dialog) return;
    const now = this.host.clock.now();
    if (!this.turn) {
      this.beginTurn(now, [{ k: 'ask' }, { k: 'think', ms: 900 }, { k: 'say', text: 'Thanks, carrying on from here.' }], DEFAULT_ASK);
    } else {
      const t = this.turn;
      this.completeStep(t);
      if (t.steps[t.i]?.k !== 'ask') t.steps.splice(t.i, 0, { k: 'ask' });
    }
    this.openDialog(now);
  }

  /** Commit the red result line for `kind` and end the turn, like a real Claude Code error. */
  forceAlert(kind: ClaudeAlertKind): void {
    const now = this.host.clock.now();
    if (kind === 'interrupted') {
      if (this.turn) this.interrupt(now);
      else {
        this.commit(results([fg(C.red, 'Interrupted by user')]), true);
        this.alert = { kind, text: 'Interrupted by user' };
        this.lastEventAt = Date.now();
      }
      return;
    }
    const text = ALERT_TEXT[kind];
    this.commit([`${fg(C.red, '⏺')} ${fg(C.red, text)}`]);
    this.endTurnQuietly(now);
    this.alert = { kind, text };
  }

  forceState(state: 'working' | 'idle'): void {
    const now = this.host.clock.now();
    if (state === 'working') {
      if (!this.turn) this.startTask(now, false);
      return;
    }
    if (!this.turn) return;
    this.dialog = null;
    this.finishTurn(now);
  }

  // ---------- rendering ----------

  private bottom(): { lines: string[]; cursorAt?: number; cursorX?: number } {
    const now = this.host.clock.now();
    const out: string[] = [];
    const t = this.turn;
    const step = t?.steps[t.i];
    if (t && step?.k === 'say' && t.shown > 0) out.push('', ...sayBlock(words(step.text).slice(0, t.shown).join(' ')));
    if (t && step?.k === 'tool' && !this.dialog) out.push('', toolLine(step, Math.floor(now / 500) % 2 ? 240 : C.grey));
    if (this.dialog) {
      out.push('', ...this.dialogLines());
      return { lines: out };
    }
    out.push('');
    if (t) {
      const glyph = SPINNER[Math.floor(now / 120) % SPINNER.length];
      const stats = `${fmtDuration(now - t.startedAt)} · ↓ ${fmtTokens(t.tokens)} tokens`;
      out.push(`\x1b[38;5;${C.orange}m${glyph}\x1b[39m \x1b[38;5;${C.orange}m${t.verb}…\x1b[38;5;${C.grey}m (${stats})\x1b[39m`, '');
    }
    out.push(RULE);
    let cursorAt = 0;
    let cursorX = 2;
    this.prompt.split('\n').forEach((line, i) => {
      chunk(line, COLS - 2).forEach((c, j) => {
        out.push(i === 0 && j === 0 ? `\x1b[38;5;${C.grey}m❯ \x1b[39m${c}` : `  ${c}`);
        cursorAt = out.length - 1;
        cursorX = 2 + width(c);
      });
    });
    out.push(RULE, this.statusLine(!!t));
    return { lines: out, cursorAt, cursorX };
  }

  private statusLine(working: boolean): string {
    const tail = working ? ' · esc to interrupt' : '';
    const hint = `\x1b[38;5;${C.grey}m (shift+tab to cycle)${tail}\x1b[39m`;
    switch (this.mode) {
      case 'plan': return `  \x1b[38;5;${C.teal}m⏸ plan mode on${hint}`;
      case 'acceptEdits': return `  \x1b[38;5;${C.purple}m⏵⏵ accept edits on${hint}`;
      case 'auto': return `  \x1b[38;5;${C.gold}m⏵⏵ auto mode on${hint}`;
      case 'bypassPermissions': return `  \x1b[38;5;${C.red}m⏵⏵ bypass permissions on${hint}`;
      default: return `  \x1b[38;5;${C.grey}m? for shortcuts${tail}\x1b[39m`;
    }
  }

  private dialogLines(): string[] {
    const d = this.dialog!;
    const s = d.spec;
    const opt = (n: number, label: string, suffix = '') => {
      const text = d.sel === n - 1 ? ` ${fg(C.select, `❯ ${n}. ${label}`)}` : `   ${n}. ${label}`;
      return suffix ? `${text} ${grey(suffix)}` : text;
    };
    const title = (s: string) => ` ${bold(fg(C.perm, s))}`;
    const top = fg(C.perm, '─'.repeat(COLS));
    const no = opt(3, 'No, and tell Claude what to do differently', '(esc)');
    if (d.kind === 'bash') {
      const head = s.bash.cmd.split(' ').slice(0, 2).join(' ');
      return [
        top, title('Bash command'), '',
        `   ${s.bash.cmd}`, `   ${grey(s.bash.desc)}`, '',
        ' Do you want to proceed?',
        opt(1, 'Yes'),
        opt(2, `Yes, and don't ask again for ${bold(head)} commands in ${this.cfg.cwd}`),
        no,
      ];
    }
    if (d.kind === 'edit') {
      const base = s.edit.file.split('/').pop();
      return [
        top, title('Edit file'), ` ${s.edit.file}`,
        DASHES, ...diffLines(s.edit.diff, ' '), DASHES,
        ` Do you want to make this edit to ${bold(base ?? s.edit.file)}?`,
        opt(1, 'Yes'),
        opt(2, 'Yes, allow all edits during this session', '(shift+tab)'),
        no,
      ];
    }
    return [
      top, title('Ready to code?'), '',
      " Here is Claude's plan:",
      DASHES, ...s.plan.map((l) => `   ${l}`), DASHES, '',
      ' Would you like to proceed?', '',
      opt(1, 'Yes, and auto-accept edits'),
      opt(2, 'Yes, and manually approve edits'),
      opt(3, 'No, keep planning', '(esc)'),
    ];
  }

  render(): Rendered {
    const b = this.bottom();
    const tail = this.transcript.slice(-ROWS);
    const all = [...tail, ...b.lines];
    const fitted = fitRows(all, ROWS, COLS);
    const visible = trimTrailingBlank(fitted);
    const offset = all.length - fitted.length;
    if (b.cursorAt === undefined) return { lines: visible };
    const y = tail.length + b.cursorAt - offset;
    return y >= 0 && y < visible.length ? { lines: visible, cursor: { x: b.cursorX ?? 0, y } } : { lines: visible };
  }

  history(n: number): string[] {
    return trimTrailingBlank([...this.transcript, ...this.bottom().lines]).slice(-n);
  }
}
