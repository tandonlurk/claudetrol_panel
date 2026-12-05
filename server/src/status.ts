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
import type { ClaudeMode, ClaudeState, PaneKind } from '@claudetrol/shared';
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

// Option line of a numbered dialog, optionally inside a "│ ... │" box: "❯ 1. Yes", "  2. No (esc)".
const OPTION_RE = /^(\s*(?:│\s*)?)(❯\s*)?(\d{1,2})[.)]\s+\S/;

interface Option { line: number; n: number; col: number; selected: boolean }

/** A numbered select (permission prompt, plan approval, AskUserQuestion) near the bottom. */
function findDialog(lines: string[], from: number): boolean {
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
    if (run.length >= 2 && run.some((o) => o.selected)) return true;
  }
  return false;
}

function lastNonEmpty(lines: string[], n: number): string[] {
  const out: string[] = [];
  for (let i = lines.length - 1; i >= 0 && out.length < n; i--) if (lines[i].trim()) out.push(lines[i]);
  return out.reverse();
}

/** Parse Claude's state and mode from a plain-text screen (one entry per screen line). */
export function parseStatus(plainLines: string[]): ScreenStatus {
  const lines = plainLines.map((l) => l.replace(/\s+$/, ''));
  while (lines.length && !lines[lines.length - 1]) lines.pop();

  const box = findPromptBox(lines);
  const tail = lastNonEmpty(lines, FALLBACK_LINES);
  // Dialogs replace the prompt box, so only a select *below* the last prompt box counts. This keeps
  // numbered lists in Claude's output (above an empty prompt box) from reading as a dialog.
  if (findDialog(lines, box ? box.bottom + 1 : 0)) {
    // The status line is hidden while a dialog is open, so the mode usually can't be read.
    return { state: 'needs_input', mode: modeFrom(tail) ?? 'unknown', looksLikeClaude: true };
  }

  if (box) {
    const status = lines.slice(box.bottom + 1, box.bottom + 4);
    const above = lines.slice(Math.max(0, box.top - SPINNER_LOOKBACK), box.top);
    const working = status.some((l) => INTERRUPT_RE.test(l)) || above.some((l) => SPINNER_RE.test(l));
    return { state: working ? 'working' : 'idle', mode: modeFrom(status) ?? 'default', looksLikeClaude: true };
  }

  const hinted = tail.some((l) => CLAUDE_HINT_RE.test(l));
  const tailMode = modeFrom(tail);
  const state: ClaudeState = tail.some((l) => INTERRUPT_RE.test(l)) ? 'working' : 'idle';
  const mode: ClaudeMode = tailMode ?? (hinted ? 'default' : 'unknown');
  return { state, mode, looksLikeClaude: hinted || tailMode !== undefined };
}
