// Screen status parser (A1). Works on plain text (ANSI stripped) captures of a pane.
//
// Claude Code's bottom-of-screen layout (2.1.x):
//   ✻ Mulling… (24s · ↓ 2.3k tokens)          <- spinner while working (optional)
//   ──────────────────────────── <label> ─     <- top rule of the prompt box (may carry a label)
//   ❯ <input, possibly several lines>
//   ──────────────────────────────────────     <- bottom rule
//     ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt   <- status line
//     ...agent list / hints...
// A permission or select dialog replaces the prompt box (and the status line) with a numbered list
// whose selected option carries a "❯" marker.
import type { ClaudeAlert, ClaudeAlertKind, ClaudeMode, ClaudeState, PaneKind } from '@claudetrol/shared';
import type { RawPane, ScreenStatus } from './types.js';

// CSI, OSC, DCS/SOS/PM/APC, charset designators, and other two-byte escapes; plus 8-bit CSI.
const ANSI_RE =
  // eslint-disable-next-line no-control-regex
  /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*\x1b\\|\x1b[()*+][0-9A-Za-z]|\x1b[@-Z\\-_]|\x9b[0-?]*[ -/]*[@-~]/g;

export function stripAnsi(s: string): string {
  return s.includes('\x1b') || s.includes('\x9b') ? s.replace(ANSI_RE, '') : s;
}

// ---------- kind ----------

const CLAUDE_CMD_RE = /^(claude|\d+[._]\d+[._]\d+)$/i;
const SHELL_CMD_RE = /^-?(zsh|bash|fish|sh|dash|ksh|mksh|tcsh|csh|nu|ash|xonsh|elvish|pwsh)$/i;
// Other coding agents, whose screens and titles can pass for Claude's. Also the platform builds ("codex-aarch64-a").
const CODEX_CMD_RE = /^codex(-[\w.-]*)?$/i;
const AGY_CMD_RE = /^agy(-[\w.-]*)?$/i;

/** The foreground command is another agent: the pane is not Claude, whatever its screen, title or hooks say. */
export function isOtherAgent(command: string): boolean {
  return otherAgent(command) !== undefined;
}

/** P13: which non-Claude agent the foreground command is. */
export function otherAgent(command: string): 'codex' | 'agy' | undefined {
  const cmd = command.trim();
  return CODEX_CMD_RE.test(cmd) ? 'codex' : AGY_CMD_RE.test(cmd) ? 'agy' : undefined;
}

// The hint each CLI shows only while a turn runs. Codex: "• Working (5s • esc to interrupt)", tied to the
// timer so its replies can't pass for it. agy has not been checked against a live screen.
const BUSY_RE = { codex: /\(\d[^)]*esc to interrupt\)/i, agy: /\besc to (cancel|interrupt)\b/i } as const;
const BUSY_LINES = 12;

/** P13: whether a codex or agy screen (plain text) shows a running turn. */
export function agentBusy(agent: 'codex' | 'agy', plainLines: string[]): boolean {
  return lastNonEmpty(plainLines, BUSY_LINES).some((l) => BUSY_RE[agent].test(l));
}

/** Claude sets its terminal title to "✳ <topic>"; while working a braille spinner glyph replaces the ✳. */
export function titleLooksLikeClaude(title: string): boolean {
  const c = title.codePointAt(0);
  return c !== undefined && (c === 0x2733 || (c >= 0x2800 && c <= 0x28ff));
}

/**
 * Kind from tmux metadata alone. A shell as the foreground command wins over a "✳" title, because
 * a pane title can outlive the Claude process that set it. (The poller still promotes such a pane
 * to 'claude' if its screen looks like Claude or hooks arrive for it.)
 */
export function detectKind(raw: RawPane): PaneKind {
  const cmd = raw.command.trim();
  if (CLAUDE_CMD_RE.test(cmd)) return 'claude';
  if (SHELL_CMD_RE.test(cmd)) return 'shell';
  if (isOtherAgent(cmd)) return 'other';
  if (titleLooksLikeClaude(raw.title)) return 'claude';
  return 'other';
}

// ---------- status ----------

const DIALOG_WINDOW = 25;     // dialogs are searched for in the bottom N lines
const FALLBACK_LINES = 6;     // without a prompt box, status markers are searched in the bottom N non-empty lines
const MAX_PROMPT_LINES = 30;  // max height of the prompt box input
const BOX_WINDOW = 30;        // the prompt box's bottom rule must be within the bottom N lines
const SPINNER_LOOKBACK = 14;  // lines above the prompt box searched for a spinner

const isRule = (l: string): boolean => /^\s*─{8,}/.test(l);
// Prompt line: "❯ " (Claude), "> " (older Claude / look-alikes), "! " (bash mode), "# " (memory mode).
const isPromptLine = (l: string): boolean => /^[❯>!#](\s|$)/.test(l);
// Spinner line while working: "✻ Mulling… (24s · ↓ 2.3k tokens)". The finished form ("✻ Crunched for 10s") has no ellipsis.
const SPINNER_RE = /^\s*[·✢✳✶✻✽*]\s+\S[^…]*…\s*\((\d|esc)/i;
const INTERRUPT_RE = /esc to interrupt/i;
const CLAUDE_HINT_RE = /shift\+tab to cycle|\? for shortcuts/i;
// Codex CLI's input line. Its footer has the same hints as Claude's ("? for shortcuts"), but it draws no ruled
// box, and Claude's prompt is "❯" or ">". This catches a Codex that tmux only knows as "node" (an npm install).
const CODEX_PROMPT_RE = /^›(\s|$)/;
const CODEX_LINES = 12;       // non-empty lines from the bottom searched for it (the input can be several lines)

function modeFrom(lines: string[]): ClaudeMode | undefined {
  for (const l of lines) {
    if (/plan mode on/i.test(l)) return 'plan';
    if (/bypass permissions on/i.test(l)) return 'bypassPermissions';
    if (/auto mode on/i.test(l)) return 'auto';
    if (/accept edits on/i.test(l)) return 'acceptEdits';
  }
  return undefined;
}

interface PromptBox { top: number; bottom: number }

/** The bottom-most prompt box: rule, prompt line (+ continuation lines), rule. */
function findPromptBox(lines: string[]): PromptBox | undefined {
  const stop = Math.max(1, lines.length - BOX_WINDOW - MAX_PROMPT_LINES);
  for (let i = lines.length - 1; i >= stop; i--) {
    if (!isPromptLine(lines[i]) || !isRule(lines[i - 1])) continue;
    for (let j = i + 1; j < lines.length && j <= i + MAX_PROMPT_LINES; j++) {
      if (!isRule(lines[j])) continue;
      if (j >= lines.length - BOX_WINDOW) return { top: i - 1, bottom: j };
      break;
    }
  }
  return undefined;
}

// ---------- alerts (P9) ----------

const ALERT_LINES = 8;        // non-empty lines searched above the prompt box (or the dialog) for an alert
const ALERT_TEXT_MAX = 200;
// A line is only an alert if the message *starts* it (after an optional marker): Claude often talks about
// limits and errors in its replies, and those lines start with prose.
const ALERT_MARKER_RE = /^\s*(?:[⎿●⏺│]\s*)*/;
const ALERT_PATTERNS: { kind: ClaudeAlertKind; re: RegExp }[] = [
  // "Interrupted · What should Claude do instead?", older "Interrupted by user"
  { kind: 'interrupted', re: /^Interrupted(?:\s*[·∙]|\s+by user\b|\s*$)/i },
  // "API Error: 529 {...}", "API Error (Request timed out.)", "API Error: Connection error."
  { kind: 'api_error', re: /^API Error(?:\s*[:(]|\s*$)/i },
  // "Claude usage limit reached. ...", "Claude AI usage limit reached|1717171717", "5-hour limit reached ∙ resets 5pm",
  // "Weekly limit reached ∙ ...", "You've hit your limit · resets 5pm", "Usage limit reached"
  { kind: 'limit', re: /^(?:Claude (?:AI )?)?(?:[\w-]+ ){0,2}(?:usage )?limit reached\b/i },
  { kind: 'limit', re: /^You['’]ve hit your (?:[\w-]+ )?limit\b/i },
];
// An echoed user message starts a turn: whatever is above it belongs to an earlier turn.
const USER_MSG_RE = /^[>❯](\s|$)/;
// "✻ Brewed for 3m 2s": the finished spinner sits between the reply and the prompt box.
const DONE_SPINNER_RE = /^\s*[·✢✳✶✻✽*]\s+\S.*\sfor\s+\d/;

/** The alert that `line` is, if its message starts with one of the known forms. */
function matchAlert(line: string, only?: ClaudeAlertKind): ClaudeAlert | undefined {
  const text = stripAnsi(line).replace(ALERT_MARKER_RE, '').trim();
  for (const p of ALERT_PATTERNS) {
    if ((!only || p.kind === only) && p.re.test(text)) return { kind: p.kind, text: Array.from(text).slice(0, ALERT_TEXT_MAX).join('') };
  }
  return undefined;
}

/**
 * Scans `lines` upward from their end over at most ALERT_LINES non-empty lines (the finished spinner doesn't
 * count) and stops at the echoed user message. Returns the nearest alert.
 */
function findAlert(lines: string[], only?: ClaudeAlertKind): ClaudeAlert | undefined {
  let seen = 0;
  for (let i = lines.length - 1; i >= 0 && seen < ALERT_LINES; i--) {
    const l = lines[i];
    if (!l.trim() || DONE_SPINNER_RE.test(l)) continue;
    if (USER_MSG_RE.test(l)) return undefined;
    seen++;
    const a = matchAlert(l, only);
    if (a) return a;
  }
  return undefined;
}

const withAlert = (s: ScreenStatus, alert: ClaudeAlert | undefined): ScreenStatus => (alert ? { ...s, alert } : s);

// Option line of a numbered dialog, optionally inside a "│ ... │" box: "❯ 1. Yes", "  2. No (esc)".
const OPTION_RE = /^(\s*(?:│\s*)?)(❯\s*)?(\d{1,2})[.)]\s+\S/;
// Option 1 of the usage-limit dialog: "❯ 1. Stop and wait for limit to reset". Permission and plan dialogs start
// with a fixed "1. Yes…" instead.
const LIMIT_OPTION_RE = /^Stop and wait\b/i;

/** Whether `line`, the option-1 line of a dialog, is the limit dialog's "Stop and wait for limit to reset". */
function isLimitOption(line: string): boolean {
  const m = OPTION_RE.exec(line);
  // The match ends with the first character of the option's text.
  return !!m && LIMIT_OPTION_RE.test(line.slice(m[0].length - 1));
}

interface Option { line: number; n: number; col: number; selected: boolean }

/** A numbered select (permission prompt, plan approval, AskUserQuestion) near the bottom: the line of its option 1, or -1. */
function findDialog(lines: string[], from: number): number {
  const opts: Option[] = [];
  for (let i = Math.max(from, lines.length - DIALOG_WINDOW); i < lines.length; i++) {
    const m = OPTION_RE.exec(lines[i]);
    if (!m) continue;
    // Column of the number itself, so "❯ 1." and "  2." line up.
    opts.push({ line: i, n: Number(m[3]), col: m[1].length + (m[2]?.length ?? 0), selected: !!m[2] });
  }
  for (let a = 0; a < opts.length; a++) {
    if (opts[a].n !== 1) continue;
    // Walk consecutive options 1, 2, 3... that are close together and aligned.
    const run = [opts[a]];
    for (let b = a + 1; b < opts.length; b++) {
      const prev = run[run.length - 1];
      const o = opts[b];
      if (o.line - prev.line > 6) break;
      if (o.n === prev.n + 1 && Math.abs(o.col - run[0].col) <= 1) run.push(o);
    }
    if (run.length >= 2 && run.some((o) => o.selected)) return run[0].line;
  }
  return -1;
}

function lastNonEmpty(lines: string[], n: number): string[] {
  const out: string[] = [];
  for (let i = lines.length - 1; i >= 0 && out.length < n; i--) if (lines[i].trim()) out.push(lines[i]);
  return out.reverse();
}

/** Parse Claude's state and mode from a plain-text screen (one entry per screen line). */
export function parseStatus(plainLines: string[]): ScreenStatus {
  // Not /\s+$/: that regex is quadratic on a long run of spaces followed by a non-space, and capture-pane -J
  // joins a wrapped line into one string of up to cols x rows cells (F29). trimEnd() strips the same characters.
  const lines = plainLines.map((l) => l.trimEnd());
  while (lines.length && !lines[lines.length - 1]) lines.pop();

  const box = findPromptBox(lines);
  const tail = lastNonEmpty(lines, FALLBACK_LINES);
  // Dialogs replace the prompt box, so only a select *below* the last prompt box counts. This keeps
  // numbered lists in Claude's output (above an empty prompt box) from reading as a dialog.
  const dialog = findDialog(lines, box ? box.bottom + 1 : 0);
  if (dialog >= 0) {
    // The status line is hidden while a dialog is open, so the mode usually can't be read.
    // A limit dialog ("You've hit your limit · resets 5pm" over "1. Stop and wait for limit to reset") keeps
    // needs_input and adds the alert; other dialogs have none. The option decides, not the text above it: a
    // permission dialog shows the command, its description and file contents there, which the model and the
    // files it reads choose, so a limit-like line there must not make the prompt look like a usage limit (F30).
    const alert = isLimitOption(lines[dialog])
      ? findAlert(lines.slice(Math.max(0, dialog - DIALOG_WINDOW), dialog), 'limit')
      : undefined;
    return withAlert({ state: 'needs_input', mode: modeFrom(tail) ?? 'unknown', looksLikeClaude: true }, alert);
  }

  if (box) {
    const status = lines.slice(box.bottom + 1, box.bottom + 4);
    const above = lines.slice(Math.max(0, box.top - SPINNER_LOOKBACK), box.top);
    const working = status.some((l) => INTERRUPT_RE.test(l)) || above.some((l) => SPINNER_RE.test(l));
    const alert = working ? undefined : findAlert(lines.slice(Math.max(0, box.top - SPINNER_LOOKBACK * 2), box.top));
    return withAlert({ state: working ? 'working' : 'idle', mode: modeFrom(status) ?? 'default', looksLikeClaude: true }, alert);
  }

  const codex = lastNonEmpty(lines, CODEX_LINES).some((l) => CODEX_PROMPT_RE.test(l));
  const hinted = !codex && tail.some((l) => CLAUDE_HINT_RE.test(l));
  const tailMode = codex ? undefined : modeFrom(tail);
  const state: ClaudeState = tail.some((l) => INTERRUPT_RE.test(l)) ? 'working' : 'idle';
  const mode: ClaudeMode = tailMode ?? (hinted ? 'default' : 'unknown');
  return withAlert({ state, mode, looksLikeClaude: hinted || tailMode !== undefined }, state === 'working' ? undefined : findAlert(tail));
}
