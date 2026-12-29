// Internal web contract between the three frontend workstreams.
// FROZEN for B1/B2/B3: only the lead edits this file. Wire types come from @claudetrol/shared.
//
// Ownership (edit only your own files):
//   B1 shell/data/mock: index.html, vite.config.ts, tsconfig.json, public/*, src/main.tsx, src/theme.css,
//                       src/data/** (public API: src/data/index.ts), src/mock/**
//   B2 views:           src/App.tsx, src/App.css, src/views/**, src/lib/**
//   B3 controls:        src/controls/** (public API: src/controls/index.ts)
//
// Theme tokens (B1 defines them on :root in src/theme.css; B2/B3 use them):
//   --bg --bg-elev --bg-elev-2 --border --text --text-dim --text-faint
//   --accent (Claude orange)  --working (green)  --needs (yellow, needs input)  --idle (grey)
//   --ok (green)  --err (red, also a P9 alert)  --plan (teal)  --auto (blue, the auto-mode chip)
//   --font-mono --font-sans  --radius  --tap (min tap target, 44px)
//   --safe-top --safe-right --safe-bottom --safe-left   (env(safe-area-inset-*))
//   --app-height  (visual viewport height in px, kept up to date by B1; fallback 100dvh)
import type {
  ClaudeMode, Cursor, DeviceList, DevicesRequest, EventMsg, FilesErrorCode, FilesRequest, HostInfo, IncomingRequest, Key, PaneId, PaneInfo, SettableMode, Transfer,
} from '@claudetrol/shared';

// ---------- connection ----------

export type ConnStatus =
  | 'checking'      // GET /api/session in flight before the first socket
  | 'connecting'    // first socket attempt in flight
  | 'open'          // socket open and `hello` received
  | 'reconnecting'  // socket lost; next attempt at `retryAt` (backoff 0.5s, 1s, 2s … 10s)
  | 'unauthorized'  // signed out: /api/session answered 401 (P3). No automatic retries; panes and screens cleared
  | 'rate_limited'; // /api/session answered 429 (P3). No automatic retries; `retryAt` is when to offer "Try again"

export interface ConnState {
  status: ConnStatus;
  /** Failed attempts since the last successful open. */
  attempt: number;
  /** ms epoch of the next reconnect attempt (status 'reconnecting'), or when "Try again" opens ('rate_limited'). */
  retryAt?: number;
  /** ms epoch of the last message from the server. */
  lastMessageAt?: number;
  serverVersion?: string;
  /** navigator.onLine */
  online: boolean;
  /** true when running against the in-browser mock (?mock=1). */
  mock: boolean;
  /** Last connection error, human readable. */
  error?: string;
}

// ---------- screens ----------

/** Latest live (non-history) screen of a pane. Stale seqs are already dropped. */
export interface PaneScreen {
  seq: number;
  lines: string[];      // ANSI SGR kept
  cursor?: Cursor;
  receivedAt: number;
}

/** Result of requestHistory (a `screen` with history:true). Never replaces the live screen. */
export interface PaneHistory {
  status: 'loading' | 'ready' | 'failed';
  lines: string[];      // scrollback + the visible lines at request time; ANSI kept
  requestedLines: number;
  /** The reply said older lines were too long to send. */
  truncated?: boolean;
  receivedAt?: number;
  error?: string;
}

// ---------- acks ----------

export type AckStatus = 'pending' | 'ok' | 'failed';
export type CommandType = 'input' | 'keys' | 'setMode' | 'history';

export interface AckEntry {
  id: string;
  type: CommandType;
  pane: PaneId;
  status: AckStatus;
  sentAt: number;
  settledAt?: number;
  /** Server error, or 'not connected' | 'disconnected' | 'timeout' from the client. */
  error?: string;
  /** setMode only: what was asked for. */
  requestedMode?: SettableMode;
  /** setMode only: final mode from the ack. */
  mode?: ClaudeMode;
}

export type SignOutResult = { ok: true } | { ok: false; error: string };

/** Returned by every command. `ack` never rejects: it resolves with status 'ok' or 'failed'. */
export interface Sent {
  id: string;
  ack: Promise<AckEntry>;
}

// ---------- store ----------

/** P16. File sharing, as far as the server pushes it. */
export interface FilesState {
  /** The server has file sharing on. */
  on: boolean;
  /** Running and recent transfers, newest first. */
  transfers: readonly Transfer[];
  /** Nearby devices asking to send something. */
  requests: readonly IncomingRequest[];
}

/** P19. Who is signed in. */
export interface DevicesState {
  /** The server lists devices. */
  on: boolean;
  /** Once `devices({op: 'list'})` was asked on this connection, and kept up to date from then on. */
  list?: DeviceList;
}

/** What a failed `files()` rejects with. */
export class FilesFailure extends Error {
  readonly code: FilesErrorCode;
  constructor(code: FilesErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface StoreState {
  conn: ConnState;
  /** Full list in server order, replaced on every hello/panes. */
  panes: PaneInfo[];
  /** P15. The Macs behind the pane list, this one first; empty with a server that has no peers. */
  hosts: HostInfo[];
  files: FilesState;
  devices: DevicesState;
  screens: Readonly<Record<PaneId, PaneScreen>>;
  history: Readonly<Record<PaneId, PaneHistory>>;
  /** Most recent ~100 acks by id. */
  acks: Readonly<Record<string, AckEntry>>;
  /** `${pane}|${type}` -> id of the most recent command of that type for that pane. */
  latestAck: Readonly<Record<string, string>>;
}

export interface Commands {
  /** Replaces the subscription (deduped). Re-sent automatically after every reconnect. */
  subscribe(live: PaneId[], preview: PaneId[]): void;
  sendInput(pane: PaneId, text: string, submit: boolean): Sent;
  sendKeys(pane: PaneId, keys: Key[]): Sent;
  setMode(pane: PaneId, mode: SettableMode): Sent;
  /** Ask for up to `lines` lines of scrollback (max 5000). Result lands in state.history[pane]. */
  requestHistory(pane: PaneId, lines: number): Sent;
  clearHistory(pane: PaneId): void;
  /** P16. Asks the server about files; rejects with a FilesFailure. The result type goes with the op (protocol.ts). */
  files<T>(req: FilesRequest): Promise<T>;
  /** P19. Asks about signed-in devices; rejects with an Error for the user. The result type goes with the op. */
  devices<T>(req: DevicesRequest): Promise<T>;
  /** Skip the backoff wait and reconnect now. While signed out or rate-limited: check the session once. */
  reconnectNow(): void;
  /** POST /api/logout (P3). On success, or if the session had already ended, the store goes to 'unauthorized'. */
  signOut(): Promise<SignOutResult>;
  /** Server `event` messages (needs_input, stopped, notification). Returns an unsubscribe. */
  onEvent(listener: (ev: EventMsg) => void): () => void;
}

export interface Store extends Commands {
  getState(): StoreState;
  /** Called after every state change (state objects are replaced immutably). */
  subscribeState(listener: () => void): () => void;
}

// ---------- public module APIs (names and signatures are fixed) ----------
// (JSX here is React 19's: `import type { JSX } from 'react'`.)
//
// src/data/index.ts (B1):
//   export const store: Store
//   export const commands: Commands             // same object as store
//   export function useStore<T>(selector: (s: StoreState) => T): T   // selector must return stable refs
//   export function usePanes(): PaneInfo[]
//   export function usePane(id: PaneId | undefined): PaneInfo | undefined
//   export function useScreen(id: PaneId | undefined): PaneScreen | undefined
//   export function useHistory(id: PaneId | undefined): PaneHistory | undefined
//   export function useConn(): ConnState
//   export function useAck(id: string | undefined): AckEntry | undefined
//   export function useLatestAck(pane: PaneId | undefined, type: CommandType): AckEntry | undefined
//
// src/controls/index.ts (B3):
//   export function PaneControls(props: PaneControlsProps): JSX.Element
//   export function ConnectionBanner(): JSX.Element | null
//   export function useAttention(): void        // App calls it once
//
// src/App.tsx (B2):
//   export default function App(): JSX.Element

// ---------- routing (hash based, so ?mock=1 in location.search survives) ----------
// Dashboard: '' or '#/'.  Focused pane: '#/p/<encodeURIComponent(paneId)>'.  B2 owns the router.

// Files (P16): '#/files/<host>/<path>', both encoded.

export const filesHref = (host?: string, path = ''): string =>
  `#/files${host ? `/${encodeURIComponent(host)}${path ? `/${encodeURIComponent(path)}` : ''}` : ''}`;

// Devices (P19). server/src/signin-client.js goes here after a sign-in from the setup page's link.
export const DEVICES_HREF = '#/devices';

export const paneHref = (id: PaneId): string => `#/p/${encodeURIComponent(id)}`;

export interface PaneControlsProps {
  /** Pane the controls act on (the focused / active tile). */
  paneId: PaneId;
}

export type { PaneInfo };
