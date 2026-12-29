// Claudetrol WebSocket protocol: the contract between server/ (Group A) and web/ (Group B).
// FROZEN: changes go through docs/PROTOCOL.md "Proposed changes" and need both sides.
// Semantics (rates, ordering, auth) live in docs/PROTOCOL.md.

export const PROTOCOL_VERSION = 1;
export const DEFAULT_PORT = 7777;
export const WS_PATH = '/ws';

/** tmux pane id, e.g. "%3". Stable for the life of the pane. P15: a peer's pane is "<host>:%3", e.g. "air:%3". */
export type PaneId = string;

export type PaneKind = 'claude' | 'shell' | 'other';
export type ClaudeState = 'working' | 'needs_input' | 'idle' | 'unknown';
/** P13. A coding agent other than Claude (Claude panes have kind 'claude'). */
export type AgentKind = 'codex' | 'agy';
export type ClaudeMode = 'default' | 'plan' | 'acceptEdits' | 'auto' | 'bypassPermissions' | 'unknown';
/** Modes the client may request via setMode. */
export type SettableMode = 'default' | 'plan' | 'acceptEdits' | 'auto';
export const SETTABLE_MODES: readonly SettableMode[] = ['default', 'acceptEdits', 'plan', 'auto'];

/** Named keys the client may send. Values are tmux key names. */
export const KEYS = [
  'Enter', 'Escape', 'Tab', 'BTab', 'Up', 'Down', 'Left', 'Right',
  'C-c', 'C-d', 'BSpace', '1', '2', '3', 'y', 'n', 'Space',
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
  /** P13. Absent for Claude and other programs, and from servers before P13. */
  agent?: AgentKind;
  /** P13. codex and agy only: the screen says a turn is running. Best effort. */
  busy?: boolean;
  /** P15. Which Mac the pane is on: a `HostInfo.name`. Set only on a peer's panes; a pane without it is on the `local` host. */
  host?: string;
}

/** P15. One Mac whose panes are on this server's list: this one (`local`) or a peer it is connected to. */
export interface HostInfo {
  name: string;
  /** True for the Mac the server runs on. */
  local?: boolean;
  /** `connecting`: not yet reached; `offline`: was lost or can't be reached; `unauthorized`: its token was refused. */
  status: 'online' | 'connecting' | 'offline' | 'unauthorized';
  /** Why a peer is not online, as a short phrase. */
  error?: string;
}

export interface Cursor { x: number; y: number }

// ---------- server -> client ----------

export interface HelloMsg { t: 'hello'; protocol: number; serverVersion: string; panes: PaneInfo[]; hosts?: HostInfo[]; features?: string[] }
/** Full pane list; sent on any topology or status change. Replaces the client's list. */
export interface PanesMsg { t: 'panes'; panes: PaneInfo[]; hosts?: HostInfo[] }
/**
 * Full snapshot of a pane. `lines` keep ANSI SGR (color) escapes; wrapped lines are joined;
 * trailing blank lines are trimmed. `seq` increases per pane; drop stale ones.
 * history=true: reply to a `history` request (scrollback + visible); does not replace the live screen.
 * truncated=true: older lines were too long to send, so `lines` holds only the newest that fit (maybe none, in a
 * history reply). Optional: an older server never sets it and an older client ignores it.
 */
export interface ScreenMsg { t: 'screen'; pane: PaneId; seq: number; lines: string[]; cursor?: Cursor; history?: boolean; truncated?: boolean }
export type PaneEventKind = 'needs_input' | 'stopped' | 'notification';
export interface EventMsg { t: 'event'; pane: PaneId; kind: PaneEventKind; message?: string; at: number }
/** Exactly one ack per client message that carries an `id`. */
export interface AckMsg { t: 'ack'; id: string; ok: boolean; error?: string; mode?: ClaudeMode }
export interface ErrorMsg { t: 'error'; message: string }
export interface PongMsg { t: 'pong' }

export type ServerMsg = HelloMsg | PanesMsg | ScreenMsg | EventMsg | AckMsg | ErrorMsg | PongMsg
  | FilesReplyMsg | TransfersMsg | FilesCallMsg
  | DevicesReplyMsg | DeviceListMsg;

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

export type ClientMsg = SubscribeMsg | InputMsg | KeysMsg | SetModeMsg | HistoryMsg | PingMsg
  | FilesMsg | FilesOfferMsg | FilesResultMsg
  | DevicesMsg;

// ---------- HTTP ----------

/** GET /api/session -> 200 SessionInfo when authed, 401 otherwise. */
export interface SessionInfo { ok: true; serverVersion: string; protocol: number }

/**
 * P12. GET /api/memes -> 200 MemeList when authed, 401 otherwise: the user's images and sounds for
 * party mode, as bare file names sorted by name. GET /api/memes/<encodeURIComponent(name)> serves one.
 */
export interface MemeList { ok: true; files: string[] }
export const MEME_IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif'] as const;
export const MEME_SOUND_EXTENSIONS = ['.mp3', '.wav', '.m4a'] as const;

export const MAX_INPUT_BYTES = 64 * 1024;
export const MAX_HISTORY_LINES = 5000;

// ---------- files (P16) ----------
// Every `path` on the wire is relative to the owning Mac's home folder, with `/` separators; '' is the home folder.

/** In `hello.features` when file sharing is on for that server. */
export const FEATURE_FILES = 'files';
/** Most files in one transfer. Bigger folders have to be zipped first. */
export const MAX_TRANSFER_FILES = 4000;
/** Most entries in one listing or search reply. */
export const MAX_LISTED_ENTRIES = 1000;
export const MAX_SEARCH_RESULTS = 200;

export interface FileEntry {
  name: string;
  path: string;
  dir: boolean;
  /** Bytes; 0 for a folder. */
  size: number;
  /** ms epoch. */
  mtime: number;
}
export interface FileListing {
  path: string;
  entries: FileEntry[];
  /** There were more than MAX_LISTED_ENTRIES. */
  truncated?: boolean;
  /** Entries left out because they are hidden, protected or unreadable. */
  hidden: number;
}
export interface FileSearch {
  entries: FileEntry[];
  /** The search stopped early (too many matches, or out of time), so a missing file may still exist. */
  partial?: boolean;
}

export interface SpaceInfo {
  /** Free bytes on the disk. */
  free: number;
  /** Bytes that must stay free. */
  keepFree: number;
  /** Bytes in the received-files folder. */
  used: number;
  /** Most bytes the received-files folder may hold. */
  cap: number;
  /** What a new transfer may still use: the smaller of the two limits, minus running transfers. Never negative. */
  available: number;
  /** The received-files folder. */
  inbox: string;
}

export interface FileDevice {
  /** A host name for a Mac; `near:<fingerprint>` for a LocalSend device. Used as `from`, `to` and `host`. */
  id: string;
  name: string;
  /** `mac`: runs Claudetrol, can be browsed. `nearby`: a LocalSend device, can only be sent to. */
  kind: 'mac' | 'nearby';
  local?: boolean;
  status: 'online' | 'offline' | 'unsupported';
  /** This Mac lets us read its files but not send to it. */
  readOnly?: boolean;
  /** Why it isn't online, as a short phrase. */
  error?: string;
}

export type TransferState = 'queued' | 'waiting' | 'sending' | 'done' | 'failed' | 'cancelled';
export interface Transfer {
  id: string;
  /** Device names, for display. */
  from: string;
  to: string;
  /** "report.pdf" or "report.pdf and 3 more". */
  title: string;
  files: number;
  bytes: number;
  /** Bytes sent so far. */
  done: number;
  /** `waiting`: the other device hasn't accepted yet. */
  state: TransferState;
  error?: string;
  by: 'panel' | 'agent' | 'nearby';
  startedAt: number;
  endedAt?: number;
  /** Once done, on a Mac: absolute paths of what was saved there (top level only). */
  saved?: string[];
}

/** A LocalSend device that isn't trusted yet wants to send files to a Mac. */
export interface IncomingRequest {
  id: string;
  /** The Mac it wants to send to. */
  host: string;
  /** What the device calls itself: its own claim, render as text. */
  device: string;
  /** The first few names. */
  names: string[];
  files: number;
  bytes: number;
  /** ms epoch; declined by itself after this. */
  expiresAt: number;
}

export interface TransferCheck {
  files: number;
  bytes: number;
  /** Hidden or protected items inside the chosen folders that won't be sent. */
  skipped: number;
  /** False when it doesn't fit; `reason` says why. */
  fits: boolean;
  reason?: string;
  /** Absent for a nearby device, which doesn't say. */
  space?: SpaceInfo;
}

export type FilesErrorCode =
  | 'off' | 'not_found' | 'denied' | 'no_space' | 'offline' | 'unsupported' | 'too_many' | 'bad_request' | 'failed';

/** What the app asks. `host`, `from` and `to` are `FileDevice.id`s. */
export type FilesRequest =
  | { op: 'devices' }                                             // -> FileDevice[]
  | { op: 'list'; host: string; path: string }                    // -> FileListing
  | { op: 'search'; host: string; query: string }                 // -> FileSearch
  | { op: 'space'; host: string }                                 // -> SpaceInfo
  | { op: 'check'; from: string; paths: string[]; to: string }    // -> TransferCheck
  | { op: 'send'; from: string; paths: string[]; to: string }     // -> { transfer: string }
  | { op: 'cancel'; transfer: string }                            // -> {}
  | { op: 'answer'; request: string; answer: 'accept' | 'always' | 'decline' } // -> {}
  /** Deletes a received file or folder: only inside that Mac's received-files folder. */
  | { op: 'remove'; host: string; path: string };                 // -> {}

/** One file of a transfer: `name` is what the receiver sees ("photos/a.jpg"), `path` where the source has it. */
export interface ManifestFile { name: string; path: string; size: number; mtime?: number }
export interface Manifest { files: ManifestFile[]; bytes: number; skipped: number; fingerprint: string }
/** Where and to whom to send with LocalSend. The receiver accepts exactly the announced files from the announced sender. */
export interface Ticket { id: string; addresses: string[]; port: number; fingerprint: string }
export interface JobStatus { state: 'waiting' | 'sending' | 'done' | 'failed' | 'cancelled'; done: number; error?: string }

/** What one Mac's server asks another's about that Mac itself. */
export type HostRequest =
  | { op: 'host.list'; path: string }                             // -> FileListing
  | { op: 'host.search'; query: string }                          // -> FileSearch
  | { op: 'host.space' }                                          // -> SpaceInfo
  | { op: 'host.manifest'; paths: string[] }                      // -> Manifest
  | { op: 'host.receive'; from: string; fingerprint: string; files: { name: string; size: number }[] } // -> Ticket
  | { op: 'host.received'; ticket: string }                       // -> { saved: string[] }
  | { op: 'host.release'; ticket: string }                        // -> { error?: string }, what went wrong on that side
  | { op: 'host.push'; files: ManifestFile[]; ticket: Ticket }    // -> { job: string }
  | { op: 'host.job'; job: string }                               // -> JobStatus
  | { op: 'host.stop'; job: string }                              // -> {}
  | { op: 'host.remove'; path: string };                          // -> {}

/** The answer comes as a FilesReplyMsg with the same id. */
export interface FilesMsg { t: 'files'; id: string; req: FilesRequest | HostRequest }
export interface FilesReplyMsg { t: 'filesReply'; id: string; ok: boolean; result?: unknown; error?: string; code?: FilesErrorCode }
/** Running and recent transfers, newest first, and open requests. Replaces the previous one; at most ~2 a second. */
export interface TransfersMsg {
  t: 'transfers';
  /** The sending server's own host name, as used in `from` and `to`. */
  self: string;
  transfers: Transfer[];
  requests: IncomingRequest[];
}
/**
 * Hub to peer: "you may read my files over this socket" (`npm run peer -- share <name> on`). The peer then
 * sends FilesCallMsg, answered by FilesResultMsg. Only reading ops are answered.
 */
export interface FilesOfferMsg { t: 'filesOffer'; name: string }
export interface FilesCallMsg { t: 'filesCall'; id: string; req: HostRequest }
export interface FilesResultMsg { t: 'filesResult'; id: string; ok: boolean; result?: unknown; error?: string; code?: FilesErrorCode }

// ---------- devices (P19) ----------

/** In `hello.features` when this client may see and change who is signed in. */
export const FEATURE_DEVICES = 'devices';

/** `script`: signed in with the access token (a script, or another Mac's server). */
export type DeviceType = 'phone' | 'tablet' | 'computer' | 'script';
/** One signed-in browser. Two browsers on one phone are two of these. */
export interface SignedInDevice {
  /** Names it in `signOut`. It can't be used to sign in. */
  id: string;
  /** "iPhone", "iPad", "Mac". */
  name: string;
  type: DeviceType;
  /** "Safari". Absent when unknown. */
  browser?: string;
  /** The one this list was sent to. */
  current?: boolean;
  /** It has the app open right now. */
  online: boolean;
  /** ms epoch. */
  signedInAt: number;
  lastSeen: number;
}
/** `off`: started without a tunnel. `retrying`: it failed or dropped, and is being started again. */
export type TunnelState = 'off' | 'starting' | 'up' | 'retrying';
export interface DeviceList {
  /** Newest sign-in first. */
  devices: SignedInDevice[];
  tunnel: TunnelState;
  /** The tunnel's hostname while it's up. It changes with every restart, and older links stop working. */
  tunnelHost?: string;
  /** P20: the other Macs whose panes are in this panel. Absent from a server that can't add Macs. */
  macs?: LinkedMac[];
  /** P20: Macs that show this Mac's panes in their panel. */
  viewers?: ViewingMac[];
  /** P20: "Add a Mac" is open, on this Mac as a whole: every signed-in device sees the same. */
  pair?: PairState;
}
export interface LinkedMac {
  /** Also the prefix of its pane ids. */
  name: string;
  status: HostInfo['status'];
  /** Why it isn't online: a sentence for the user. */
  error?: string;
}
export interface ViewingMac { id: string; name: string; online: boolean }
export interface PairState {
  /**
   * `looking` for Macs. `connecting` to the one picked. `compare`: both screens show `code`, and this one waits for
   * its person. `waiting`: they said yes here, and the other Mac hasn't answered. Then `done` or `failed`.
   */
  step: 'looking' | 'connecting' | 'compare' | 'waiting' | 'done' | 'failed';
  /** Macs with "Add a Mac" open, while looking. */
  found: { id: string; name: string }[];
  /** `adding`: this Mac will show the other's panes. `added`: the other Mac asked for ours. */
  role?: 'adding' | 'added';
  /** The other Mac's name, once there is one. */
  mac?: string;
  /** Six digits. */
  code?: string;
  /** `failed`: a sentence for the user. */
  error?: string;
  /** Nothing can be sent on the network: usually macOS's Local Network permission. */
  blocked?: boolean;
  /** Ms until it closes by itself. */
  closesIn: number;
}
/** A sign-in link for one more device. Works once. */
export interface Invite {
  url: string;
  /** How long it still works, in ms: the two clocks may differ. */
  expiresIn: number;
  /** The QR code of `url`: one string per row, '1' for a dark square. No quiet zone. */
  qr: string[];
}
export type DevicesRequest =
  | { op: 'list' }                       // -> DeviceList, and a DeviceListMsg on every change from then on
  | { op: 'invite' }                     // -> Invite. Fails unless the tunnel is up
  | { op: 'signOut'; device: string }    // -> {}. Its sockets close with 4401
  // P20. Each answers {}; what happens next arrives as DeviceListMsg.
  | { op: 'pair'; act: 'open' | 'close' | 'cancel' }
  | { op: 'pair'; act: 'confirm'; code: string } // the code on the screen when they tapped
  | { op: 'pairAdd'; mac: string }       // an id from `found`
  | { op: 'removeMac'; name: string }    // one of `macs`
  | { op: 'removeViewer'; id: string };  // one of `viewers`
/** The answer comes as a DevicesReplyMsg with the same id. */
export interface DevicesMsg { t: 'devices'; id: string; req: DevicesRequest }
export interface DevicesReplyMsg { t: 'devicesReply'; id: string; ok: boolean; result?: unknown; error?: string }
export interface DeviceListMsg extends DeviceList { t: 'deviceList' }
