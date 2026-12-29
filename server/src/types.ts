// Internal server interfaces. Each module is built behind these so A1/A2/A3 can work in parallel.
// Factories (each module exports exactly these; index.ts wires them):
//   tmux.ts    (A1) createTmuxClient(opts: TmuxClientOptions): TmuxClient
//   status.ts  (A1) parseStatus(plainLines: string[]): ScreenStatus
//                   detectKind(raw: RawPane): PaneKind
//   poller.ts  (A1) createPaneStore(opts: PaneStoreOptions): PaneStore
//   actions.ts (A3) createActions(opts: ActionsOptions): Actions
//   hooks.ts   (A3) parseHookRequest(req: HookRequest, secret: string): HookParseResult
//   auth.ts    (A2) createAuth(opts: AuthOptions): Auth
//   http.ts    (A2) createServer(deps: ServerDeps): { listen(port: number, host: string): Promise<number /* bound port */>;
//                     listenHook(socketPath: string): Promise<void> /* /api/hook on a Unix socket */; close(): Promise<void> }
//   ws.ts      (A2) attachWebSocket(...)  (internal to A2)
//   tunnel.ts  (A2) startTunnel(port: number): Promise<{ url: string; stop(): void }>
import type { EventEmitter } from 'node:events';
import type {
  ClaudeAlert, ClaudeMode, ClaudeState, Cursor, DeviceType, HostInfo, Key, PaneEventKind, PaneId, PaneInfo, PaneKind, SettableMode,
} from '@claudetrol/shared';
import type { DevicesService } from './devices';
import type { FilesService } from './files/service';
import type { HostPolicy } from './hosts';
import type { LinkService } from './link/types';

// ---------- tmux (A1) ----------

export interface TmuxClientOptions {
  /** tmux -L socket name. undefined = the user's default server. Tests MUST use an isolated one. */
  socket?: string;
}

/** One row of `tmux list-panes -a`. */
export interface RawPane {
  id: PaneId;          // #{pane_id}
  session: string;     // #{session_name}
  window: number;      // #{window_index}
  index: number;       // #{pane_index}
  title: string;       // #{pane_title}
  cwd: string;         // #{pane_current_path}
  command: string;     // #{pane_current_command}
  pid: number;         // #{pane_pid}
  cols: number;        // #{pane_width}
  rows: number;        // #{pane_height}
  active: boolean;     // #{pane_active}
  left: number;        // #{pane_left}
  top: number;         // #{pane_top}
  windowActive: boolean; // #{window_active}
  zoomed: boolean;     // #{window_zoomed_flag}: true for every pane of a zoomed window
}

export interface CaptureOptions {
  /** Keep ANSI SGR escapes (-e). Default true. */
  ansi?: boolean;
  /** Include this many scrollback lines above the visible area (-S -N). Default 0. */
  history?: number;
  /** Aborting it stops the capture, which rejects with 'cancelled'. */
  signal?: AbortSignal;
}

export interface Capture {
  lines: string[];     // wrapped lines joined (-J), trailing blank lines trimmed
  cursor?: Cursor;
  truncated?: boolean; // older lines were left out to keep the size down
}

/** All calls use execFile (never a shell). Rejects on tmux error (e.g. pane gone). */
export interface TmuxClient {
  listPanes(): Promise<RawPane[]>;
  capture(pane: PaneId, opts?: CaptureOptions): Promise<Capture>;
  /** send-keys -l -- text   (no newlines; caller splits/pastes) */
  sendLiteral(pane: PaneId, text: string): Promise<void>;
  /** send-keys <names...>  (tmux key names, e.g. "Enter", "BTab", "C-c") */
  sendKeys(pane: PaneId, keys: string[]): Promise<void>;
  /** load-buffer (stdin) + paste-buffer -p -d (bracketed paste) */
  paste(pane: PaneId, text: string): Promise<void>;
}

// ---------- status (A1) ----------

/** Derived from the plain-text (no ANSI) screen. */
export interface ScreenStatus {
  state: ClaudeState;  // 'working' if "esc to interrupt"; 'needs_input' if a numbered permission/select dialog; else 'idle'
  mode: ClaudeMode;    // from status line: "⏸ plan mode on" | "accept edits on" | "auto mode on" | "bypass permissions on" | default
  /** True if the screen looks like Claude Code at all (status line / prompt box seen). */
  looksLikeClaude: boolean;
  /** P9. A turn that ended badly (interrupt, usage limit, API error). Only when not working. */
  alert?: ClaudeAlert;
}

// ---------- hooks (A3 parses, A1's store merges) ----------

export type HookEventName = 'SessionStart' | 'UserPromptSubmit' | 'Notification' | 'Stop' | 'SessionEnd';

export interface HookEvent {
  pane: PaneId;              // from $TMUX_PANE
  event: HookEventName;
  sessionId?: string;
  message?: string;          // Notification message
  at: number;                // ms epoch (server receive time)
}

export interface HookRequest {
  headers: Record<string, string | string[] | undefined>;
  body: string;              // raw JSON Claude Code passed to the hook on stdin
}

export type HookParseResult =
  | { ok: true; event: HookEvent }
  | { ok: false; status: 400 | 403; error: string };

// ---------- pane store / poller (A1) ----------

export interface PaneStoreOptions {
  tmux: TmuxClient;
  /** Defaults: live 200ms, preview 1000ms, background 3000ms, topology 2000ms. Tests shorten these. */
  intervals?: Partial<{ live: number; preview: number; background: number; topology: number }>;
}

export interface ScreenSnapshot {
  pane: PaneId;
  seq: number;               // per-pane, increments on every content change
  lines: string[];           // ANSI kept
  cursor?: Cursor;
  truncated?: boolean;       // older lines were too long to send (MAX_SCREEN_BYTES)
}

export interface PaneEvent {
  pane: PaneId;
  kind: PaneEventKind;
  message?: string;
  at: number;
}

/**
 * Status merge rules (A1 implements in applyHook + the poller):
 *  - kind: 'claude' if detectKind(raw) says so, OR any hook event has arrived for that pane
 *    (until SessionEnd), OR the screen looksLikeClaude. Never while another agent (Codex) is the foreground command.
 *  - state: if the screen says 'working' or 'needs_input' -> use the screen.
 *    Otherwise a Notification hook whose message mentions permission/approval -> 'needs_input' until the
 *    next UserPromptSubmit/Stop hook or a screen change to working. UserPromptSubmit -> 'working' until Stop.
 *    Otherwise 'idle'.
 *  - mode: always from the screen (hooks don't report it).
 *  - events: emit 'needs_input' on any transition into needs_input; 'stopped' on a Stop hook OR (no hooks
 *    seen for the pane) a screen transition working -> idle; 'notification' on other Notification hooks.
 *  - Emit 'panes' only when something in PaneInfo[] actually changes (deep compare).
 */
export interface PaneStore extends EventEmitter {
  start(): Promise<void>;
  stop(): void;
  getPanes(): PaneInfo[];
  getScreen(pane: PaneId): ScreenSnapshot | undefined;
  /** Per WS client interest. The poller polls each pane at the fastest rate any client wants. */
  setInterest(clientId: string, live: PaneId[], preview: PaneId[]): void;
  removeClient(clientId: string): void;
  /** Capture now (after input/keys) and emit if changed. */
  refresh(pane: PaneId): Promise<ScreenSnapshot | undefined>;
  applyHook(ev: HookEvent): void;
  hasPane(pane: PaneId): boolean;
  /** P15. Present only with peers: the Macs behind the pane list. Sent with every `panes` message. */
  getHosts?(): HostInfo[] | undefined;
  // events: 'panes' (PaneInfo[]), 'screen' (ScreenSnapshot), 'event' (PaneEvent)
}

// ---------- actions (A3) ----------

export interface ActionsOptions {
  tmux: TmuxClient;
  /** Current mode of a pane from a fresh capture (index wires parseStatus over tmux.capture({ansi:false})). */
  readMode: (pane: PaneId) => Promise<ClaudeMode>;
  /** Ask the store to capture now and push (index wires store.refresh). */
  refresh: (pane: PaneId) => Promise<unknown>;
  /** Delay before Enter after text (ms). Default 100. Tests set 0. */
  submitDelayMs?: number;
  /** Delay between BTab presses before re-reading the mode (ms). Default 150. */
  modeStepDelayMs?: number;
}

export interface SetModeResult { ok: boolean; mode: ClaudeMode; error?: string }

/** All per-pane calls are serialized through a per-pane queue. */
export interface Actions {
  /** single-line -> sendLiteral; multi-line -> paste; submit -> wait submitDelayMs then Enter. */
  input(pane: PaneId, text: string, submit: boolean): Promise<void>;
  keys(pane: PaneId, keys: Key[]): Promise<void>;
  /** Read mode; press BTab and re-read up to 6 times until target. */
  setMode(pane: PaneId, mode: SettableMode): Promise<SetModeResult>;
  /** Aborting `signal` rejects with 'cancelled': a queued capture is skipped, a running one killed. */
  history(pane: PaneId, lines: number, signal?: AbortSignal): Promise<Capture>;
}

// ---------- auth + http (A2) ----------

export interface AuthOptions {
  token: string;
  /** Failed attempts per client IP per window before 429. Default 10 per 60s. */
  maxFailures?: number;
  windowMs?: number;
  /** A one-time login code works for this long. Default 10 minutes. */
  codeTtlMs?: number;
  /** A session ends after this long without use. Default 7 days. */
  sessionIdleMs?: number;
  /** A session ends this long after sign-in, however much it's used. Default 30 days. */
  sessionMaxAgeMs?: number;
  /**
   * The same two limits for a session signed in on a loopback Host (localhost, 127.x.x.x, ::1), whose cookie
   * the browser sends to every local port (SECURITY-REVIEW F18). Defaults 1 hour and 12 hours; never longer
   * than the limits above.
   */
  loopbackIdleMs?: number;
  loopbackMaxAgeMs?: number;
  /** Clock, for tests. Default Date.now. */
  now?: () => number;
}

/** One-time login code (PROTOCOL.md P3). */
export interface LoginCode {
  code: string;
  /** ms epoch. */
  expiresAt: number;
}

/** What a session was signed in from (P19). */
export interface DeviceLabel { name: string; type: DeviceType; browser?: string }

/** A live session, for the list of devices (P19). */
export interface AuthSession extends DeviceLabel {
  /** The id used everywhere else in the server. */
  id: string;
  /** Random and unrelated to `id` and the cookie: the only one that leaves the server. */
  publicId: string;
  signedInAt: number;
  lastSeen: number;
  /** P20: another Mac's server, signed in over this link (its id in peers.json). */
  link?: string;
}

export interface LoginOptions {
  /** P20: see AuthSession.link. Ends the link's earlier sessions. */
  link?: string;
  /** Default: an unknown browser. */
  device?: DeviceLabel;
  /** The sign-in request's Cookie header: the session it holds on this Host is replaced by the new one. */
  replaces?: string | undefined;
}

export interface Auth {
  /** Constant-time compare. */
  checkToken(candidate: string): boolean;
  /** Mint a random one-time login code for `/auth?code=` (P3). Only the newest eight stay valid. */
  issueCode(): LoginCode;
  /** Consume a login code: true at most once per issued code, and only before it expires. */
  redeemCode(candidate: string): boolean;
  /** Make an unused code worthless (P19). */
  revokeCode(code: string): void;
  /**
   * True when cookie `ct_auth` names a live session (F6). A session bound to a Host only counts on that Host
   * (a request without a Host doesn't match it), and one signed in on a loopback Host needs its `key` too
   * (F18). Counts as use of the session (idle expiry).
   */
  isAuthed(cookieHeader: string | undefined, host?: string, key?: string): boolean;
  /** Opaque id of the live session behind the Cookie header (never the cookie value), like isAuthed. */
  sessionOf(cookieHeader: string | undefined, host?: string, key?: string): string | undefined;
  /** Like sessionOf, but doesn't count as use: for a request that may still be refused (F21). */
  peekSession(cookieHeader: string | undefined, host?: string, key?: string): string | undefined;
  /**
   * For the requests that can't carry a key (`<img>`, `<audio>`): the cookie on its Host is enough. Counts as
   * use only for a session that has no key.
   */
  isCookieAuthed(cookieHeader: string | undefined, host?: string): boolean;
  /** True when the Cookie header names any live session, on whatever Host: not a guess, and not to be cleared. */
  holdsLiveSession(cookieHeader: string | undefined): boolean;
  /** Mark a session used; false if it has ended (logout, idle expiry, lifetime). */
  touchSession(id: string): boolean;
  /** true when the Cookie header carries any `ct_auth` value (a wrong one counts as a failed attempt; none doesn't). */
  hasCookie(cookieHeader: string | undefined): boolean;
  /**
   * Start a new session: its Set-Cookie value and, on a loopback Host, the key that goes with it (F18). Only a
   * digest of the key is kept.
   */
  login(secure: boolean, host?: string, opts?: LoginOptions): { cookie: string; key?: string };
  /** The live sessions, newest sign-in first, without those that a newer sign-in of the same browser replaced. */
  sessions(): AuthSession[];
  /** End the session with this public id. False if there is none. */
  endPublic(publicId: string): boolean;
  /** End every session bound to this hostname: a dead tunnel's can't be used again. */
  endOnHost(hostname: string): void;
  /** Called after a session starts or ends. Returns an unsubscribe. */
  onSessionsChange(listener: () => void): () => void;
  /**
   * login() for a caller with no use for the key (on a loopback Host the session is then good for cookie-only
   * requests alone): the Set-Cookie value. secure=true when the request came over https
   * (x-forwarded-proto / cf-visitor from cloudflared). `host` (the login request's Host) binds the session to
   * that Host and picks its limits (AuthOptions); the cookie's Max-Age is the session's lifetime.
   */
  cookie(secure: boolean, host?: string): string;
  /** Set-Cookie value that deletes the session cookie. */
  clearCookie(secure: boolean): string;
  /** End the session behind the Cookie header (on that Host, with its key). Returns its id if one ended. */
  logout(cookieHeader: string | undefined, host?: string, key?: string): string | undefined;
  /** Called with the id of every session that ends by logout, idle expiry or lifetime. Returns an unsubscribe. */
  onSessionEnd(listener: (id: string) => void): () => void;
  /** P20: the name of the linked Mac this session belongs to, also while it's being replaced. Undefined for a person's. */
  linkedAs(id: string): string | undefined;
  /**
   * Rate-limit key for the client: cf-connecting-ip when the TCP peer is loopback (cloudflared), else the
   * socket address. IPv6 is grouped by /64.
   */
  clientIp(headers: Record<string, string | string[] | undefined>, remoteAddress: string | undefined): string;
  /**
   * true = blocked (429). Check this only after the credentials failed: valid credentials are never
   * rate-limited (SECURITY-REVIEW F5).
   */
  isRateLimited(ip: string): boolean;
  recordFailure(ip: string): void;
}

export interface ServerDeps {
  store: PaneStore;
  actions: Actions;
  auth: Auth;
  hookSecret: string;
  parseHookRequest: (req: HookRequest, secret: string) => HookParseResult;
  /** Absolute path to web/dist (may not exist in dev). */
  staticDir: string;
  serverVersion: string;
  /** Host header allow-list (F10). Default: loopback names only. */
  hosts?: HostPolicy;
  /** The folder behind /api/memes (P12). Default: <repo root>/memes, or CLAUDETROL_MEMES_DIR. */
  memesDir?: string;
  /** P16. Absent when file sharing is off. */
  files?: FilesService;
  /** P20: linked Macs sign in and say where they are. Absent in tests that don't need it. */
  links?: LinkService;
  /** P19. Absent in tests that don't need it. */
  devices?: DevicesService;
}

export type { ClaudeMode, ClaudeState, Key, PaneId, PaneInfo, PaneKind, SettableMode };
