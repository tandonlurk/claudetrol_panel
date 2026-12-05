// npm run hooks:install [-- --uninstall] [--dry-run] [--settings <path>]
// Adds (or removes) the Claudetrol hook to Claude Code's settings.json. Other settings and hooks
// are preserved, the file is backed up before every write (the newest 5 backups are kept), the write is
// atomic and refused if the file changed meanwhile, and running it twice changes nothing.
// The hook runs a read-only copy of hooks/claudetrol-hook.sh in the private config dir, never the file in
// this repo: Claude Code runs it in every session without asking, so a repo edit (an agent, a pull) must
// not change what runs until someone deliberately re-runs this installer (SECURITY-REVIEW F2).
import { randomBytes } from 'node:crypto';
import {
  accessSync, chmodSync, copyFileSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync,
  renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { configDirPath, hookSocketPath, loadOrCreateSecret, MAX_SOCKET_PATH } from '../server/src/config';

export const HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'Notification', 'Stop', 'SessionEnd'] as const;
const MARKER = 'claudetrol-hook.sh';
/** How many of its own settings.json backups the installer keeps; older ones are deleted. */
export const BACKUPS_KEPT = 5;
const BACKUP_INFIX = '.claudetrol-backup-';
const BACKUP_STAMP = /^\d{8}T\d{9}Z$/; // backupStamp(): fixed width, so names sort by age

export const HOOK_SCRIPT_PATH = fileURLToPath(new URL('../hooks/claudetrol-hook.sh', import.meta.url));
/** Where the installer copies the script (mode 0500); the settings.json hooks point here. */
export const installedHookPath = (): string => join(configDirPath(), MARKER); // no mkdir: --dry-run creates nothing

/**
 * The exact settings.json `command` strings that count as Claudetrol's (SECURITY-REVIEW F11):
 * - `shellQuote(installedHookPath())`: what this installer writes (the copy in the config dir);
 * - `shellQuote(HOOK_SCRIPT_PATH)`: what it wrote before F2 (this checkout's hooks/claudetrol-hook.sh).
 * Only hooks whose command equals one of these is ever replaced or removed. Anything else, such as a
 * user's wrapper that runs the script with extra arguments or a copy elsewhere, is left alone.
 */
export function ourCommands(): string[] {
  return [...new Set([shellQuote(installedHookPath()), shellQuote(HOOK_SCRIPT_PATH)])];
}

const isObj = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isOurs = (h: unknown, ours: ReadonlySet<string>) => isObj(h) && typeof h.command === 'string' && ours.has(h.command);

/** Claude Code runs the command through a shell, so quote paths with spaces etc. */
export function shellQuote(path: string): string {
  return /^[\w/.+@%:,=-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`;
}

/** Returns a copy of settings without any hook whose command is exactly one of `ours`. */
export function removeClaudetrolHooks(settings: any, ours: Iterable<string>): any {
  const own = new Set(ours);
  const out = isObj(settings) ? structuredClone(settings) : {};
  if (!isObj(out.hooks)) return out;
  let removedAny = false;
  for (const [event, groups] of Object.entries(out.hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept: unknown[] = [];
    for (const g of groups) {
      if (!isObj(g) || !Array.isArray(g.hooks) || !g.hooks.some((h: unknown) => isOurs(h, own))) {
        kept.push(g);
        continue;
      }
      removedAny = true;
      const inner = g.hooks.filter((h: unknown) => !isOurs(h, own));
      if (inner.length > 0) kept.push({ ...g, hooks: inner });
    }
    if (kept.length > 0 || groups.length === 0) out.hooks[event] = kept;
    else delete out.hooks[event];
  }
  if (removedAny && Object.keys(out.hooks).length === 0) delete out.hooks;
  return out;
}

/** Why our hooks can't be added without replacing something of the user's, or undefined if they can. */
export function hooksShapeError(settings: any): string | undefined {
  if (!isObj(settings) || !Object.hasOwn(settings, 'hooks')) return undefined;
  if (!isObj(settings.hooks)) return '"hooks" is not an object';
  for (const event of HOOK_EVENTS) {
    if (Object.hasOwn(settings.hooks, event) && !Array.isArray(settings.hooks[event])) {
      return `"hooks.${event}" is not an array`;
    }
  }
  return undefined;
}

/**
 * Returns a copy of settings with exactly one Claudetrol hook per event: entries whose command is `command`
 * or one of `legacy` are replaced. Throws (see hooksShapeError) rather than replace a malformed `hooks`.
 */
export function addClaudetrolHooks(settings: any, command: string, legacy: Iterable<string> = []): any {
  const problem = hooksShapeError(settings);
  if (problem) throw new Error(`${problem}; refusing to replace it`);
  const out = removeClaudetrolHooks(settings, [command, ...legacy]);
  if (!isObj(out.hooks)) out.hooks = {};
  for (const event of HOOK_EVENTS) {
    const groups = Array.isArray(out.hooks[event]) ? out.hooks[event] : [];
    out.hooks[event] = [...groups, { hooks: [{ type: 'command', command }] }];
  }
  return out;
}

function* hookEntries(settings: any): Generator<Record<string, any>> {
  if (!isObj(settings) || !isObj(settings.hooks)) return;
  for (const groups of Object.values(settings.hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups) if (isObj(g) && Array.isArray(g.hooks)) yield* g.hooks.filter(isObj);
  }
}

function countOurs(settings: any, ours: ReadonlySet<string>): number {
  let n = 0;
  for (const h of hookEntries(settings)) if (isOurs(h, ours)) n++;
  return n;
}

/** Commands that mention claudetrol-hook.sh but aren't exactly ours: left alone, but worth pointing out. */
function lookalikes(settings: any, ours: ReadonlySet<string>): string[] {
  const found = new Set<string>();
  for (const h of hookEntries(settings)) {
    if (typeof h.command === 'string' && h.command.includes(MARKER) && !ours.has(h.command)) found.add(h.command);
  }
  return [...found];
}

function backupStamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, '').replace('.', '');
}

/** Copies settingsPath to a new backup next to it; on a name clash (same millisecond) the next one is used. */
function backUp(settingsPath: string): string {
  for (let ms = Date.now(), tries = 0; ; ms++, tries++) {
    const backup = `${settingsPath}${BACKUP_INFIX}${backupStamp(ms)}`;
    try {
      copyFileSync(settingsPath, backup, constants.COPYFILE_EXCL);
      return backup;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || tries >= 1000) throw e;
    }
  }
}

/**
 * Deletes all but the newest `keep` of this installer's own backups of settingsPath, i.e. regular files
 * named `<settings file name>.claudetrol-backup-<stamp>` next to it. Nothing else is touched.
 * Returns the names it deleted.
 */
export function pruneBackups(settingsPath: string, keep = BACKUPS_KEPT): string[] {
  const dir = dirname(settingsPath);
  const prefix = basename(settingsPath) + BACKUP_INFIX;
  const ours = readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.startsWith(prefix) && BACKUP_STAMP.test(d.name.slice(prefix.length)))
    .map((d) => d.name)
    .sort();
  const old = ours.slice(0, Math.max(0, ours.length - keep));
  for (const name of old) rmSync(join(dir, name), { force: true });
  return old;
}

function readIfExists(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/**
 * The first path writeSettingsFile (and the backup) would need to write but can't, or undefined. Checked
 * before anything is written, so a read-only settings.json leaves no backup, secret or script copy behind.
 * A read-only settings file is respected even though the rename only needs its directory.
 */
function unwritablePath(settingsPath: string, exists: boolean): string | undefined {
  let paths: string[];
  if (exists) {
    let real: string;
    try {
      real = realpathSync(settingsPath);
    } catch {
      return undefined; // gone since we read it: writeSettingsFile reports that
    }
    // The file (access follows a symlink), the backup next to the path as named, the temp file + rename
    // next to the file a symlink points at.
    paths = [settingsPath, dirname(settingsPath), dirname(real)];
  } else {
    let dir = dirname(settingsPath); // created by writeSettingsFile, so its nearest existing ancestor counts
    while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
    paths = [dir];
  }
  return paths.find((p) => {
    try {
      accessSync(p, constants.W_OK);
      return false;
    } catch {
      return true;
    }
  });
}

/**
 * Atomically replaces settingsPath with `json` (a temp file next to it, then a rename), unless the file no
 * longer holds `basedOn`, the text the edit was computed from (null: it didn't exist). In that case it
 * writes nothing and returns false, so another writer's change (Claude Code, a dotfile sync) isn't lost.
 * A symlinked settings file stays a link: the file it points to is the one replaced. The replacement
 * keeps that file's mode; a new file gets 0600, since settings.json often ends up holding API keys.
 */
export function writeSettingsFile(settingsPath: string, json: string, basedOn: string | null): boolean {
  let real = settingsPath;
  let mode = 0o600;
  if (basedOn === null) {
    mkdirSync(dirname(settingsPath), { recursive: true });
  } else {
    try {
      real = realpathSync(settingsPath);
      mode = statSync(real).mode & 0o777;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false; // deleted since we read it
      throw e;
    }
    accessSync(real, constants.W_OK); // a read-only settings file stays unwritten, as with an in-place write
  }
  const tmp = `${real}.claudetrol-tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(tmp, json, { flag: 'wx', mode });
    chmodSync(tmp, mode); // the umask may have dropped bits; keep the original mode exactly
    if (readIfExists(real) !== basedOn) {
      rmSync(tmp, { force: true });
      return false;
    }
    renameSync(tmp, real);
    return true;
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

const USAGE = `Usage: npm run hooks:install [-- --uninstall] [--dry-run] [--settings <path>]
  --uninstall        remove the Claudetrol hooks
  --dry-run          print the resulting settings.json without writing anything
  --settings <path>  settings file (default: $CLAUDETROL_SETTINGS_PATH or ~/.claude/settings.json)`;

export interface MainIO {
  log?: (line: string) => void;
  error?: (line: string) => void;
}

/** Returns the process exit code. */
export function main(argv: string[] = process.argv.slice(2), io: MainIO = {}): number {
  const log = io.log ?? ((s: string) => console.log(s));
  const error = io.error ?? ((s: string) => console.error(s));

  let uninstall = false;
  let dryRun = false;
  let settingsArg: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--uninstall') uninstall = true;
    else if (a === '--dry-run') dryRun = true;
    else if (a === '--settings' || a.startsWith('--settings=')) {
      const v = a === '--settings' ? argv[++i] : a.slice('--settings='.length);
      if (!v || v.startsWith('--')) { error(`--settings needs a path\n${USAGE}`); return 2; }
      settingsArg = v;
    }
    else if (a === '-h' || a === '--help') { log(USAGE); return 0; }
    else { error(`Unknown argument: ${a}\n${USAGE}`); return 2; }
  }

  const settingsPath = resolve(
    settingsArg ?? process.env.CLAUDETROL_SETTINGS_PATH ?? join(homedir(), '.claude', 'settings.json'),
  );

  let before: any = {};
  const text = readIfExists(settingsPath); // what the edit is based on; the write is refused if it changes
  if (text !== null && text.trim() !== '') {
    try {
      before = JSON.parse(text);
    } catch (e) {
      error(`Could not parse ${settingsPath}: ${(e as Error).message}. Fix it and re-run; nothing was changed.`);
      return 1;
    }
    if (!isObj(before)) {
      error(`${settingsPath} is not a JSON object; nothing was changed.`);
      return 1;
    }
  }
  const problem = uninstall ? undefined : hooksShapeError(before);
  if (problem) {
    error(`${settingsPath}: ${problem}, and installing would replace it. Fix it and re-run; nothing was changed.`);
    return 1;
  }

  if (!uninstall && !existsSync(HOOK_SCRIPT_PATH)) {
    error(`Hook script not found at ${HOOK_SCRIPT_PATH}`);
    return 1;
  }
  const installed = installedHookPath();
  const command = shellQuote(installed);
  const ours = new Set(ourCommands());
  const after = uninstall ? removeClaudetrolHooks(before, ours) : addClaudetrolHooks(before, command, ours);
  const json = JSON.stringify(after, null, 2) + '\n';

  if (dryRun) {
    log(json.trimEnd());
    log(`(dry run: ${settingsPath} was not changed)`);
    return 0;
  }

  const changed = JSON.stringify(before) !== JSON.stringify(after);
  const blocked = changed ? unwritablePath(settingsPath, text !== null) : undefined;
  if (blocked) {
    error(blocked === settingsPath
      ? `${settingsPath} is not writable; nothing was changed.`
      : `${blocked} is not writable, so ${settingsPath} can't be updated; nothing was changed.`);
    return 1;
  }

  const others = lookalikes(after, ours);
  if (others.length > 0) {
    log(`Left alone ${others.length} hook command(s) that mention ${MARKER} but aren't exactly what this installer writes:`);
    for (const c of others) log(`  ${c}`);
  }

  if (!uninstall) {
    const sock = hookSocketPath('default', configDirPath());
    if (Buffer.byteLength(sock) > MAX_SOCKET_PATH) {
      error(`Warning: the hook socket path ${sock} is longer than ${MAX_SOCKET_PATH} bytes, so the server `
        + 'can\'t receive hooks there (it says "Claude hooks: OFF"). Use a shorter CLAUDETROL_CONFIG_DIR.');
    }
    loadOrCreateSecret('hook-secret');
    // Always refresh the copy, so re-running the installer is how script changes take effect.
    rmSync(installed, { force: true });
    copyFileSync(HOOK_SCRIPT_PATH, installed, constants.COPYFILE_EXCL);
    chmodSync(installed, 0o500);
  }

  const removed = countOurs(before, ours);
  if (!changed) {
    if (uninstall) rmSync(installed, { force: true });
    log(uninstall
      ? `No Claudetrol hooks in ${settingsPath}; nothing to remove.`
      : `Claudetrol hooks already installed in ${settingsPath}; refreshed the script copy at ${installed}.`);
    return 0;
  }

  if (text !== null) {
    log(`Backed up ${settingsPath} -> ${backUp(settingsPath)}`);
    const pruned = pruneBackups(settingsPath);
    if (pruned.length > 0) log(`  deleted ${pruned.length} older backup(s); the newest ${BACKUPS_KEPT} are kept`);
  }
  if (!writeSettingsFile(settingsPath, json, text)) {
    error(`${settingsPath} changed during ${uninstall ? 'uninstall' : 'install'}; nothing was written. Re-run.`);
    return 1;
  }

  if (uninstall) {
    rmSync(installed, { force: true }); // only now that no hook points at it
    log(`Removed ${removed} Claudetrol hook entr${removed === 1 ? 'y' : 'ies'} from ${settingsPath}.`);
  } else {
    log(`Installed Claudetrol hooks (${HOOK_EVENTS.join(', ')}) in ${settingsPath}`);
    log(`  command: ${command} (a read-only copy of ${HOOK_SCRIPT_PATH}; re-run this installer after changing it)`);
    if (removed > 0) log(`  replaced ${removed} older Claudetrol hook entr${removed === 1 ? 'y' : 'ies'}`);
  }
  log('Hint: running Claude Code sessions may not pick up hook changes; review them with /hooks or restart those sessions.');
  return 0;
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isDirectRun()) process.exitCode = main();
