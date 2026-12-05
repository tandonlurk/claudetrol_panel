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
function writePrivateFile(file: string, data: string): void {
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
