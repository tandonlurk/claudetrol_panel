// Pure pane helpers shared by the dashboard and the focus view.
import {
  MAX_HISTORY_LINES, type ClaudeAlert, type ClaudeAlertKind, type ClaudeMode, type PaneId, type PaneInfo,
} from '@claudetrol/shared';
import type { PaneHistory } from '../contracts';
import { isBlankLine, isSolidDashRule, stripAnsi } from './ansi';

// Claude sets the title to "✳ <topic>" and animates a spinner glyph in front of it while working.
const LEADING_GLYPHS = /^[\s⠀-⣿·✢✳✶✻✽️]+/u;
// The default tmux pane title of a shell is the Mac's hostname, which says nothing about the pane.
const HOSTNAME_TITLE = /^[A-Za-z0-9][A-Za-z0-9-]*\.local$/;

export function basename(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  if (!trimmed) return path ? '/' : '';
  return trimmed.slice(trimmed.lastIndexOf('/') + 1);
}

/** "~/dev/claudetrol_panel" style, keeping at most the last two segments after the home dir. */
export function shortCwd(cwd: string): string {
  if (!cwd) return '';
  const home = /^\/(?:Users|home)\/[^/]+/.exec(cwd);
  let rest = home ? cwd.slice(home[0].length) : cwd;
  const prefix = home ? '~' : '';
  const parts = rest.split('/').filter(Boolean);
  if (parts.length > 2) rest = '/…/' + parts.slice(-2).join('/');
  else rest = parts.length ? '/' + parts.join('/') : '';
  return prefix + rest || '/';
}

export function displayTitle(pane: Pick<PaneInfo, 'title' | 'cwd' | 'command' | 'kind' | 'target'>): string {
  const t = pane.title.replace(LEADING_GLYPHS, '').trim();
  if (t && !(pane.kind !== 'claude' && HOSTNAME_TITLE.test(t))) return t;
  return basename(pane.cwd) || pane.command || pane.target;
}

/** working = green, needs = yellow, error = red (P9 alert), the rest neutral. */
export type StatusTone = 'working' | 'needs' | 'error' | 'idle' | 'unknown' | 'command';

export interface PaneStatus {
  tone: StatusTone;
  label: string;
}

const ALERT_LABELS: Record<ClaudeAlertKind, string> = {
  interrupted: 'interrupted',
  limit: 'usage limit',
  api_error: 'API error',
};

/**
 * `labels[key]` for the table's own keys only. The key is the server's: `__proto__` or `constructor`
 * would find an object or a function on a plain object, and React can't render one (F37).
 */
export function labelFor(labels: Readonly<Record<string, string>>, key: string, fallback: string): string {
  return Object.hasOwn(labels, key) ? labels[key] : fallback;
}

/**
 * The alert the UI shows (red), if any. A working pane's alert is stale. A pane that waits for input
 * shows that instead (F31): text above an ordinary permission dialog can read like a limit message,
 * and a dialog needs an answer whatever its alert says.
 */
export function paneAlert(pane: Pick<PaneInfo, 'claude'>): ClaudeAlert | undefined {
  const c = pane.claude;
  return c && c.state !== 'working' && c.state !== 'needs_input' ? c.alert : undefined;
}

/**
 * Claude panes: their state, with an alert winning over idle (not over needs input: see paneAlert).
 * Shells and others: the running command.
 */
export function paneStatus(pane: Pick<PaneInfo, 'kind' | 'command' | 'claude'>): PaneStatus {
  if (pane.kind === 'claude') {
    if (needsInput(pane)) return { tone: 'needs', label: 'needs input' };
    const alert = paneAlert(pane);
    if (alert) return { tone: 'error', label: labelFor(ALERT_LABELS, alert.kind, 'error') };
    switch (pane.claude?.state) {
      case 'working': return { tone: 'working', label: 'working' };
      case 'idle': return { tone: 'idle', label: 'idle' };
      default: return { tone: 'unknown', label: '—' };
    }
  }
  return { tone: 'command', label: pane.command || pane.kind };
}

export function needsInput(pane: Pick<PaneInfo, 'claude'>): boolean {
  return pane.claude?.state === 'needs_input';
}

const MODE_LABELS: Record<ClaudeMode, string> = {
  default: 'default',
  acceptEdits: 'accept edits',
  plan: 'plan',
  auto: 'auto',
  bypassPermissions: 'bypass',
  unknown: '',
};

/** Short chip label; '' for unknown. */
export function modeLabel(mode: ClaudeMode | undefined): string {
  return mode ? labelFor(MODE_LABELS, mode, '') : '';
}

/** needs input (yellow) first, then errors (red), then the rest in server order (stable). */
export function sortForDashboard<T extends Pick<PaneInfo, 'claude'>>(panes: readonly T[]): T[] {
  const needs: T[] = [];
  const errors: T[] = [];
  const rest: T[] = [];
  for (const p of panes) {
    // Same precedence as paneStatus: a pane waiting for input is yellow even with an alert (F31).
    if (needsInput(p)) needs.push(p);
    else if (paneAlert(p)) errors.push(p);
    else rest.push(p);
  }
  return needs.length || errors.length ? needs.concat(errors, rest) : rest;
}

export interface Summary {
  total: number;
  /** Every needs_input pane, with or without an alert: the same count as the title and badge (F31). */
  needs: number;
  working: number;
  /** Panes showing an alert (red): idle or unknown ones, as paneStatus shows them. */
  errors: number;
}

export function summarize(panes: readonly Pick<PaneInfo, 'claude' | 'busy'>[]): Summary {
  let needs = 0;
  let working = 0;
  let errors = 0;
  for (const p of panes) {
    if (p.claude?.state === 'working' || p.busy) working++;
    else if (needsInput(p)) needs++;
    else if (paneAlert(p)) errors++;
  }
  return { total: panes.length, needs, working, errors };
}

/**
 * Index where Claude Code's bottom chrome starts: the prompt box between the last two `────`
 * rules, plus the status line(s) under it. Returns lines.length when it isn't recognised.
 */
export function chromeStart(lines: readonly string[]): number {
  const n = lines.length;
  let last = -1;
  for (let i = n - 1; i >= Math.max(0, n - 12); i--) {
    if (isSolidDashRule(lines[i])) { last = i; break; }
  }
  if (last < 0) return n;
  for (let i = last - 1; i >= Math.max(0, last - 40); i--) {
    if (isSolidDashRule(lines[i])) return i;
  }
  return n;
}

/**
 * Indices of the lines a dashboard card previews: the last `max` non-blank lines. For a claude
 * pane not waiting on a dialog, the prompt box and status line are dropped so the preview shows
 * the conversation; in needs_input the dialog is what matters, so nothing is dropped.
 */
export function previewIndices(
  lines: readonly string[],
  pane: Pick<PaneInfo, 'kind' | 'claude'>,
  max = 8,
): number[] {
  let end = lines.length;
  if (pane.kind === 'claude' && !needsInput(pane)) end = chromeStart(lines);
  const out: number[] = [];
  for (let i = end - 1; i >= 0 && out.length < max; i--) {
    if (!isBlankLine(lines[i])) out.push(i);
  }
  return out.reverse();
}

/**
 * History replies include the visible screen at request time. Cut the history where the live
 * screen begins: find the live screen's first few non-blank lines near the end of the history;
 * failing that, drop the last `rows` lines. Trailing blank lines of the result are trimmed.
 */
export function trimHistoryOverlap(
  history: readonly string[],
  live: readonly string[],
  rows: number,
  keyLines = 3,
): string[] {
  const norm = (s: string) => stripAnsi(s).trimEnd();
  const key: string[] = [];
  for (const l of live) {
    const t = norm(l);
    if (t.trim()) {
      key.push(t);
      if (key.length === keyLines) break;
    }
  }
  let cut = -1;
  if (key.length) {
    const from = Math.max(0, history.length - Math.max(rows, live.length) * 2 - 20);
    const nb: { i: number; t: string }[] = [];
    for (let i = from; i < history.length; i++) {
      const t = norm(history[i]);
      if (t.trim()) nb.push({ i, t });
    }
    // Latest match wins. A match may run off the end of the history (the live screen scrolled
    // after the request) as long as at least two key lines (or the whole key) line up.
    const minMatch = Math.min(2, key.length);
    for (let j = nb.length - minMatch; j >= 0 && cut < 0; j--) {
      const m = Math.min(key.length, nb.length - j);
      let ok = true;
      for (let k = 0; k < m && ok; k++) ok = nb[j + k].t === key[k];
      if (ok) cut = nb[j].i;
    }
  }
  if (cut < 0) cut = Math.max(0, history.length - Math.max(0, rows));
  while (cut > 0 && isBlankLine(history[cut - 1])) cut--;
  return history.slice(0, cut);
}

/** Lines the first history pull asks for. Later pulls ask for MAX_HISTORY_LINES. */
export const FIRST_HISTORY_LINES = 2000;

/**
 * Lines the next history pull asks for. A failed request is retried as it was. After any reply,
 * short or not, the next pull asks for the most: the user refreshes, nothing retries on its own.
 */
export function nextHistoryLines(h: PaneHistory | undefined): number {
  if (h?.status === 'failed') return h.requestedLines || FIRST_HISTORY_LINES;
  return h && h.lines.length > 0 ? MAX_HISTORY_LINES : FIRST_HISTORY_LINES;
}

/**
 * The last reply filled its request, so a bigger one may find more scrollback. A short reply means
 * the pane has no more, or the server dropped the oldest lines to fit its reply size cap (F20);
 * asking for more lines changes neither. A truncated reply can still hold as many lines as asked for
 * (they include the visible screen), but more would bring back the same newest ones.
 */
export function hasMoreHistory(h: PaneHistory): boolean {
  return !h.truncated && h.requestedLines < MAX_HISTORY_LINES && h.lines.length >= h.requestedLines;
}

/**
 * Panes shown as live tiles in the focus view: the active pane plus the next ones in server
 * order, preferring needs_input panes. While the active pane is already one of `prev`, the
 * previous tiles are kept so tapping a tile doesn't reshuffle the grid. Returned in server order.
 */
export function pickTiles(
  panes: readonly Pick<PaneInfo, 'id' | 'claude'>[],
  activeId: PaneId | undefined,
  count: number,
  prev: readonly PaneId[] = [],
): PaneId[] {
  const start = activeId === undefined ? -1 : panes.findIndex((p) => p.id === activeId);
  if (start < 0 || activeId === undefined) return [];
  const n = Math.max(1, Math.min(count, panes.length));
  if (n === 1) return [activeId];
  const chosen: PaneId[] = [activeId];
  const has = (id: PaneId) => chosen.includes(id);
  if (prev.includes(activeId)) {
    const exists = new Set(panes.map((p) => p.id));
    for (const id of prev) if (chosen.length < n && exists.has(id) && !has(id)) chosen.push(id);
  }
  const ring = panes.slice(start + 1).concat(panes.slice(0, start));
  for (const p of ring) if (chosen.length < n && needsInput(p) && !has(p.id)) chosen.push(p.id);
  for (const p of ring) if (chosen.length < n && !has(p.id)) chosen.push(p.id);
  const order = new Map(panes.map((p, i) => [p.id, i]));
  return chosen.sort((a, b) => order.get(a)! - order.get(b)!);
}

export function sameIds(a: readonly PaneId[], b: readonly PaneId[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// Folders people keep projects in. Under the home directory the folder after one of these is the project.
const PROJECT_HOMES: ReadonlySet<string> = new Set([
  'documents', 'desktop', 'downloads', 'dev', 'developer', 'projects', 'project', 'code', 'src', 'repos',
  'repo', 'work', 'workspace', 'workspaces', 'github', 'git', 'sites', 'sandbox', 'school', 'courses',
]);

/** Ids, timestamps and hashes ("949307943487", "3f9a1c0be2d4"): they say nothing about where you are. */
const NOISE = /^(?:\d{5,}|[0-9a-f]{8,}|[0-9a-f]{8}-[0-9a-f-]{27})$/i;

function lastSteps(rest: readonly string[]): string[] {
  return rest.length > 2 ? ['…', ...rest.slice(-2)] : [...rest];
}

/**
 * A pane's directory as a small label that says what it is: under the home directory the big folder
 * ("dev", "Documents"), then the project folder inside it, then the last steps below that
 * ("dev/claudetrol_panel/web/src"). A first folder that isn't a project holder is itself the project
 * ("irontrack/app/api"). Elsewhere the top folder, then the last steps ("tmp/…/scratchpad/sim"), with
 * macOS's /private dropped. Id-like folders are skipped everywhere. Empty for no cwd.
 */
export function shortPath(cwd: string | undefined): string {
  if (!cwd) return '';
  const home = /^\/(?:Users|home)\/[^/]+(?=\/|$)/.exec(cwd);
  if (home) {
    const parts = cwd.slice(home[0].length).split('/').filter((p) => p && !NOISE.test(p));
    if (!parts.length) return '~';
    const holder = PROJECT_HOMES.has(parts[0]!.toLowerCase());
    const head = holder ? parts.slice(0, 2) : parts.slice(0, 1);
    return [...head, ...lastSteps(parts.slice(head.length))].join('/');
  }
  const parts = cwd.replace(/^\/private(?=\/)/, '').split('/').filter((p) => p && !NOISE.test(p));
  if (!parts.length) return '/';
  return [parts[0]!, ...lastSteps(parts.slice(1))].join('/');
}
