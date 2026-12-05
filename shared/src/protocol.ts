// Claudetrol WebSocket protocol: the contract between server/ (Group A) and web/ (Group B).
// FROZEN: changes go through docs/PROTOCOL.md "Proposed changes" and need both sides.
// Semantics (rates, ordering, auth) live in docs/PROTOCOL.md.

export const PROTOCOL_VERSION = 1;
export const DEFAULT_PORT = 7777;
export const WS_PATH = '/ws';

/** tmux pane id, e.g. "%3". Stable for the life of the pane. */
export type PaneId = string;

export type PaneKind = 'claude' | 'shell' | 'other';
export type ClaudeState = 'working' | 'needs_input' | 'idle' | 'unknown';
export type ClaudeMode = 'default' | 'plan' | 'acceptEdits' | 'auto' | 'bypassPermissions' | 'unknown';
/** Modes the client may request via setMode. */
export type SettableMode = 'default' | 'plan' | 'acceptEdits' | 'auto';
export const SETTABLE_MODES: readonly SettableMode[] = ['default', 'acceptEdits', 'plan', 'auto'];

/** Named keys the client may send. Values are tmux key names. */
export const KEYS = [
  'Enter', 'Escape', 'Tab', 'BTab', 'Up', 'Down', 'Left', 'Right',
  'C-c', 'C-d', 'BSpace', '1', '2', '3', 'y', 'n',
] as const;
export type Key = (typeof KEYS)[number];

/** How Claude's last turn ended badly, read from the screen (P9). */
export type ClaudeAlertKind = 'interrupted' | 'limit' | 'api_error';
export interface ClaudeAlert {
  kind: ClaudeAlertKind;
  /** The screen line that shows it: ANSI stripped, trimmed, at most 200 chars. Pane text: render as text. */
  text: string;
}

export interface ClaudeStatus {
  state: ClaudeState;
  mode: ClaudeMode;
  /**
   * P9. Only while not working: the last turn ended with an interrupt, a usage limit or an API error.
   * Gone once the next turn starts. Absent from servers before P9.
   */
  alert?: ClaudeAlert;
  /** From hooks, if installed. */
  sessionId?: string;
  /** ms epoch of the last hook event for this pane. */
  lastEventAt?: number;
}

export interface PaneInfo {
  id: PaneId;
  /** Human label "session:window.index", e.g. "0:1.3". */
  target: string;
  session: string;
  window: number;
  index: number;
  /** Pane title (Claude sets "✳ <topic>"); falls back to cwd basename. */
  title: string;
  cwd: string;
  /** pane_current_command, e.g. "zsh", "2_1_337". */
  command: string;
  kind: PaneKind;
  cols: number;
  rows: number;
  /**
   * P9. Position in its window, in cells (#{pane_left}, #{pane_top}). With cols and rows this redraws
   * the window's layout; tmux's 1-cell borders are the gaps. Absent from servers before P9.
   */
  left?: number;
  top?: number;
  /** P9. The window is its session's current window (#{window_active}). */
  windowActive?: boolean;
  /** Active pane of its window in tmux. */
  active: boolean;
  /** Present iff kind === 'claude'. */
  claude?: ClaudeStatus;
}

export interface Cursor { x: number; y: number }

// ---------- server -> client ----------

export interface HelloMsg { t: 'hello'; protocol: number; serverVersion: string; panes: PaneInfo[] }
/** Full pane list; sent on any topology or status change. Replaces the client's list. */
export interface PanesMsg { t: 'panes'; panes: PaneInfo[] }
/**
 * Full snapshot of a pane. `lines` keep ANSI SGR (color) escapes; wrapped lines are joined;
 * trailing blank lines are trimmed. `seq` increases per pane; drop stale ones.
 * history=true: reply to a `history` request (scrollback + visible); does not replace the live screen.
 */
export interface ScreenMsg { t: 'screen'; pane: PaneId; seq: number; lines: string[]; cursor?: Cursor; history?: boolean }
export type PaneEventKind = 'needs_input' | 'stopped' | 'notification';
export interface EventMsg { t: 'event'; pane: PaneId; kind: PaneEventKind; message?: string; at: number }
/** Exactly one ack per client message that carries an `id`. */
export interface AckMsg { t: 'ack'; id: string; ok: boolean; error?: string; mode?: ClaudeMode }
export interface ErrorMsg { t: 'error'; message: string }
export interface PongMsg { t: 'pong' }

export type ServerMsg = HelloMsg | PanesMsg | ScreenMsg | EventMsg | AckMsg | ErrorMsg | PongMsg;

// ---------- client -> server ----------

/** Replaces the previous subscription. live ≈ 200ms updates, preview ≈ 1s. */
export interface SubscribeMsg { t: 'subscribe'; live: PaneId[]; preview: PaneId[] }
/** Literal text (multi-line OK). submit=true presses Enter after it. */
export interface InputMsg { t: 'input'; id: string; pane: PaneId; text: string; submit: boolean }
export interface KeysMsg { t: 'keys'; id: string; pane: PaneId; keys: Key[] }
/** Cycles Shift+Tab until the mode shows; ack.ok tells if it got there, ack.mode is the final mode. */
export interface SetModeMsg { t: 'setMode'; id: string; pane: PaneId; mode: SettableMode }
/** Answered by an ack plus a ScreenMsg with history=true. Max 5000 lines. */
export interface HistoryMsg { t: 'history'; id: string; pane: PaneId; lines: number }
export interface PingMsg { t: 'ping' }

export type ClientMsg = SubscribeMsg | InputMsg | KeysMsg | SetModeMsg | HistoryMsg | PingMsg;

// ---------- HTTP ----------

/** GET /api/session -> 200 SessionInfo when authed, 401 otherwise. */
export interface SessionInfo { ok: true; serverVersion: string; protocol: number }

export const MAX_INPUT_BYTES = 64 * 1024;
export const MAX_HISTORY_LINES = 5000;
