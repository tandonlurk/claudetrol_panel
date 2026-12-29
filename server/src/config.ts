// Shared on-disk config: ~/.config/claudetrol/{token,hook-secret,runtime.json,hook-<tmux>.sock,claudetrol-hook.sh}
// Written in Step 0; used by auth.ts (A2), hooks.ts + install-hooks (A3), index.ts.
import { randomBytes } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** The config dir's path, without creating it (configDir() creates it). */
export function configDirPath(): string {
  return process.env.CLAUDETROL_CONFIG_DIR ?? join(homedir(), '.config', 'claudetrol');
}

export function configDir(): string {
  const dir = configDirPath();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The hook socket and the installed hook script rely on nobody else being able to write here.
  try {
    if ((statSync(dir).mode & 0o077) !== 0) chmodSync(dir, 0o700);
  } catch { /* not ours to change; mkdir above already used 0700 for a new dir */ }
  return dir;
}

/**
 * Write `data` to `file` as a fresh 0600 file: a new temp file in the same dir, then a rename over `file`.
 * Rewriting in place would leave the data, for a moment, under whatever mode an existing file had.
 */
export function writePrivateFile(file: string, data: string): void {
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
    chmodSync(tmp, 0o600); // the umask can only remove bits, but keep it exact
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** Read a 256-bit hex secret from configDir()/name, creating it (mode 0600) if missing or invalid. */
export function loadOrCreateSecret(name: 'token' | 'hook-secret'): string {
  const file = join(configDir(), name);
  if (existsSync(file)) {
    const v = readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{64}$/.test(v)) {
      if ((statSync(file).mode & 0o077) !== 0) chmodSync(file, 0o600);
      return v;
    }
  }
  const v = randomBytes(32).toString('hex');
  writePrivateFile(file, v + '\n');
  return v;
}

/** Replace a secret (e.g. `npm start -- --rotate-token`). */
export function rotateSecret(name: 'token' | 'hook-secret'): string {
  const v = randomBytes(32).toString('hex');
  writePrivateFile(join(configDir(), name), v + '\n');
  return v;
}

export interface RuntimeInfo { port: number; pid: number; startedAt: number; tunnelUrl?: string }

const runtimeFile = () => join(configDir(), 'runtime.json');

/** Informational only (port, pid, tunnel URL); hooks don't use it. Removed on shutdown. */
export function writeRuntimeInfo(info: RuntimeInfo): void {
  writePrivateFile(runtimeFile(), JSON.stringify(info, null, 2) + '\n'); // 0600 even if an older copy wasn't
}

/** Delete runtime.json if it still describes the process `pid` (another server may have replaced it). */
export function removeRuntimeInfo(pid: number): void {
  const file = runtimeFile();
  try {
    if ((JSON.parse(readFileSync(file, 'utf8')) as RuntimeInfo).pid === pid) unlinkSync(file);
  } catch { /* missing or unreadable */ }
}

/**
 * Unix socket the server listens on for Claude hooks, one per tmux server: the hook script derives
 * `tmuxSocket` from $TMUX (the basename of the tmux socket path: "default" unless tmux -L was used), so
 * hooks from panes of one tmux server only reach the Claudetrol mirroring that server.
 */
export function hookSocketPath(tmuxSocket = 'default', dir = configDir()): string {
  return join(dir, `hook-${tmuxSocket}.sock`);
}

/** Longest Unix socket path (sun_path is 104 bytes on macOS, 108 on Linux, including the NUL). */
export const MAX_SOCKET_PATH = 103;

// ---------- peers (P15): other Macs whose panes this server lists ----------

export interface PeerConfig {
  /** Short label, also the pane-id prefix: `air:%3`. */
  name: string;
  /** Where that Mac's Claudetrol server listens, e.g. `http://air.local:7777`. Origin only. */
  url: string;
  /** That server's access token (its `<config dir>/token`), for a peer added with `npm run peer`. */
  token?: string;
  /** Instead of the token, for a Mac added in the app (P20): see link/types.ts. Both or neither. */
  id?: string;
  key?: string;
  /** With `id`: since when that Mac has had this address (ms epoch, its clock). */
  at?: number;
  /** P16: that Mac may browse and fetch this Mac's files over the connection this server opens to it. */
  share?: boolean;
}

/** A Mac that shows this Mac's panes (P20). */
export interface HubConfig {
  id: string;
  key: string;
  /** What it called itself when it was paired. */
  name: string;
  /** Its last known address, and since when. */
  url?: string;
  at?: number;
}

export interface PeersFile {
  /** What to call this Mac in the panes list. Default: its hostname. */
  name?: string;
  peers: PeerConfig[];
  hubs: HubConfig[];
}

export const PEER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** `http(s)://host[:port]` as an origin, or undefined for anything else (credentials, paths and queries are dropped). */
export function normalizePeerUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
    if (!u.hostname) return undefined;
    return u.origin;
  } catch {
    return undefined;
  }
}

const peersFile = () => join(configDirPath(), 'peers.json');

/**
 * Reads `<config dir>/peers.json`. Bad entries are skipped and described in `problems` (never thrown), so one
 * typo can't stop the server. A missing file means no peers.
 */
export function readPeers(): { file: PeersFile; problems: string[] } {
  const problems: string[] = [];
  const out: PeersFile = { peers: [], hubs: [] };
  let raw: string;
  try {
    raw = readFileSync(peersFile(), 'utf8');
  } catch {
    return { file: out, problems };
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { file: out, problems: ['peers.json is not valid JSON'] };
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return { file: out, problems: ['peers.json must be an object'] };
  }
  const d = data as Record<string, unknown>;
  if (typeof d.name === 'string' && d.name.trim()) out.name = d.name.trim().slice(0, 32);
  const seen = new Set<string>();
  for (const p of Array.isArray(d.peers) ? d.peers : []) {
    const e = (p ?? {}) as Record<string, unknown>;
    const name = typeof e.name === 'string' ? e.name.toLowerCase() : '';
    const url = normalizePeerUrl(e.url);
    const token = typeof e.token === 'string' ? e.token.trim() : '';
    const link = readLink(e);
    if (!PEER_NAME_RE.test(name)) problems.push(`peer ${JSON.stringify(e.name)}: name must be a-z, 0-9, - or _ (max 32)`);
    else if (!url) problems.push(`peer ${name}: url must be http:// or https://`);
    else if (!link && !/^[0-9a-f]{64}$/.test(token)) problems.push(`peer ${name}: token must be the 64 hex characters from that Mac's token file`);
    else if (seen.has(name)) problems.push(`peer ${name}: listed twice`);
    else {
      seen.add(name);
      out.peers.push({ name, url, ...(link ?? { token }), ...(e.share === true ? { share: true } : {}) });
    }
  }
  for (const h of Array.isArray(d.hubs) ? d.hubs : []) {
    const e = (h ?? {}) as Record<string, unknown>;
    const link = readLink(e);
    if (!link || out.hubs.some((o) => o.id === link.id)) continue; // written by the app only: nobody to tell about a typo
    const url = normalizePeerUrl(e.url);
    out.hubs.push({ ...link, name: typeof e.name === 'string' && e.name ? e.name.slice(0, 32) : 'Mac', ...(url ? { url } : {}) });
  }
  return { file: out, problems };
}

export const LINK_ID_RE = /^[0-9a-f]{32}$/;

function readLink(e: Record<string, unknown>): { id: string; key: string; at?: number } | undefined {
  if (typeof e.id !== 'string' || !LINK_ID_RE.test(e.id) || typeof e.key !== 'string' || !/^[0-9a-f]{64}$/.test(e.key)) return undefined;
  return { id: e.id, key: e.key, ...(typeof e.at === 'number' && Number.isFinite(e.at) ? { at: e.at } : {}) };
}

function writePeers(change: (file: PeersFile) => PeersFile): void {
  const { name, peers, hubs } = change(readPeers().file);
  configDir();
  writePrivateFile(peersFile(), JSON.stringify({ ...(name ? { name } : {}), peers, ...(hubs.length ? { hubs } : {}) }, null, 2) + '\n');
}

/** Adds or replaces a hub, by its link id (P20). */
export function saveHub(hub: HubConfig): void {
  writePeers((f) => ({ ...f, hubs: [...f.hubs.filter((h) => h.id !== hub.id), hub] }));
}

export function removeHub(id: string): boolean {
  if (!readPeers().file.hubs.some((h) => h.id === id)) return false;
  writePeers((f) => ({ ...f, hubs: f.hubs.filter((h) => h.id !== id) }));
  return true;
}

/** Records where a linked Mac is now. False if the link is unknown, or the address no news: an older or the same one. */
export function moveLink(id: string, url: string, at: number): 'peer' | 'hub' | false {
  const { file } = readPeers();
  const newer = (e: { id?: string; url?: string; at?: number }): boolean => e.id === id && at > (e.at ?? 0) && url !== e.url;
  const role = file.peers.some(newer) ? 'peer' : file.hubs.some(newer) ? 'hub' : false;
  if (role) {
    const move = <T extends { id?: string; url?: string; at?: number }>(e: T): T => (newer(e) ? { ...e, url, at } : e);
    writePeers((f) => ({ ...f, peers: f.peers.map(move), hubs: f.hubs.map(move) }));
  }
  return role;
}

/** Adds or replaces a peer in `peers.json` (mode 0600). */
export function savePeer(peer: PeerConfig): void {
  writePeers((f) => ({ ...f, peers: [...f.peers.filter((p) => p.name !== peer.name), peer] }));
}

export function removePeer(name: string): boolean {
  if (!readPeers().file.peers.some((p) => p.name === name)) return false;
  writePeers((f) => ({ ...f, peers: f.peers.filter((p) => p.name !== name) }));
  return true;
}

// ---------- files (P16) ----------

export interface TrustedDevice {
  /** SHA-256 of the device's certificate, uppercase hex. */
  fingerprint: string;
  name: string;
}

export interface FilesConfig {
  enabled: boolean;
  /** Most bytes the received-files folder may hold. */
  maxInboxBytes: number;
  /** Bytes a transfer must leave free on the disk. */
  keepFreeBytes: number;
  /** LocalSend's port. If it's taken, the next free one is used. */
  port: number;
  /** LocalSend devices whose files are accepted without asking. */
  trusted: TrustedDevice[];
}

export const GB = 1_000_000_000;
export const DEFAULT_FILES_CONFIG: FilesConfig = {
  enabled: false, maxInboxBytes: 20 * GB, keepFreeBytes: 10 * GB, port: 53317, trusted: [],
};
export const FINGERPRINT_RE = /^[0-9A-F]{64}$/;

const filesFile = () => join(configDirPath(), 'files.json');

/** `<config dir>/files.json`. Missing means off; a bad value falls back to its default. */
export function readFilesConfig(): FilesConfig {
  let d: Record<string, unknown>;
  try {
    const v: unknown = JSON.parse(readFileSync(filesFile(), 'utf8'));
    if (typeof v !== 'object' || v === null) return { ...DEFAULT_FILES_CONFIG };
    d = v as Record<string, unknown>;
  } catch {
    return { ...DEFAULT_FILES_CONFIG };
  }
  const bytes = (v: unknown, dflt: number): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : dflt);
  const trusted: TrustedDevice[] = [];
  for (const t of Array.isArray(d.trusted) ? d.trusted : []) {
    const e = (t ?? {}) as Record<string, unknown>;
    if (typeof e.fingerprint === 'string' && FINGERPRINT_RE.test(e.fingerprint)) {
      trusted.push({ fingerprint: e.fingerprint, name: typeof e.name === 'string' ? e.name.slice(0, 64) : 'device' });
    }
  }
  return {
    enabled: d.enabled === true,
    maxInboxBytes: bytes(d.maxInboxBytes, DEFAULT_FILES_CONFIG.maxInboxBytes),
    keepFreeBytes: bytes(d.keepFreeBytes, DEFAULT_FILES_CONFIG.keepFreeBytes),
    port: Number.isInteger(d.port) && (d.port as number) >= 0 && (d.port as number) < 65536 ? (d.port as number) : DEFAULT_FILES_CONFIG.port,
    trusted,
  };
}

export function saveFilesConfig(patch: Partial<FilesConfig>): FilesConfig {
  const next = { ...readFilesConfig(), ...patch };
  configDir();
  writePrivateFile(filesFile(), JSON.stringify(next, null, 2) + '\n');
  return next;
}
