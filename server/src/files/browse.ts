// P16: listing, searching and collecting files for a transfer. Everything goes through the scope.
import { execFile } from 'node:child_process';
import { readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  MAX_LISTED_ENTRIES, MAX_SEARCH_RESULTS, MAX_TRANSFER_FILES,
  type FileEntry, type FileListing, type FileSearch, type ManifestFile,
} from '@claudetrol/shared';
import { FilesError } from './errors';
import { nameAllowed, pathAllowed, type Scope } from './scope';

const WALK_MS = 5000;
const SPOTLIGHT_MS = 6000;
/** Left out of folder transfers and of the slow search: big, and rebuilt with one command. */
const SKIPPED_DIRS = new Set(['node_modules', '__pycache__']);
/** A manifest travels in one WebSocket message, which may be at most 1 MiB. */
const MAX_MANIFEST_BYTES = 700 * 1024;

const join = (dir: string, name: string): string => (dir ? `${dir}/${name}` : name);

async function entry(scope: Scope, rel: string): Promise<FileEntry | undefined> {
  try {
    const { st } = await scope.resolve(rel);
    const dir = st.isDirectory();
    return { name: path.posix.basename(rel), path: rel, dir, size: dir ? 0 : st.size, mtime: Math.round(st.mtimeMs) };
  } catch {
    return undefined; // off limits, a dead link, or gone since
  }
}

/** Like Promise.all(map), with at most `n` at a time. */
async function mapLimit<T, R>(items: readonly T[], n: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  }));
  return out;
}

export async function listDir(scope: Scope, rel: string): Promise<FileListing> {
  const dir = await scope.resolve(rel);
  if (!dir.st.isDirectory()) throw new FilesError('bad_request', 'not a folder');
  const names = await readdir(dir.file);
  const shown = names.filter((n) => pathAllowed(join(dir.rel, n))).sort((a, b) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' }));
  const cut = shown.slice(0, MAX_LISTED_ENTRIES);
  const entries = (await mapLimit(cut, 32, (n) => entry(scope, join(dir.rel, n)))).filter((e) => e !== undefined);
  entries.sort((a, b) => Number(b.dir) - Number(a.dir)); // folders first; stable, so still by name
  return {
    path: dir.rel, entries, hidden: names.length - shown.length + (cut.length - entries.length),
    ...(shown.length > cut.length ? { truncated: true } : {}),
  };
}

function spotlight(root: string, query: string): Promise<string[]> {
  return new Promise((resolve) => {
    execFile('/usr/bin/mdfind', ['-0', '-onlyin', root, '-name', query],
      { timeout: SPOTLIGHT_MS, maxBuffer: 32 * 1024 * 1024 },
      (_err, out) => resolve(out.split('\0').filter((p) => p.startsWith('/')))); // on an error: whatever came, or nothing
  });
}

/** The slow way, for folders Spotlight doesn't index. Breadth first, so shallow matches come before the time is up. */
async function walk(scope: Scope, words: string[], ms: number): Promise<{ found: string[]; partial: boolean }> {
  const found: string[] = [];
  const until = Date.now() + ms;
  let level = [''];
  while (level.length) {
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 16) {
      if (Date.now() > until || found.length >= MAX_SEARCH_RESULTS * 2) return { found, partial: true };
      await Promise.all(level.slice(i, i + 16).map(async (rel) => {
        const list = await readdir(path.join(scope.root, rel), { withFileTypes: true }).catch(() => []);
        for (const d of list) {
          const p = join(rel, d.name);
          if (!pathAllowed(p)) continue;
          if (matches(d.name, words)) found.push(p);
          if (d.isDirectory() && !SKIPPED_DIRS.has(d.name)) next.push(p);
        }
      }));
    }
    level = next;
  }
  return { found, partial: false };
}

const fold = (s: string): string => s.normalize('NFC').toLowerCase();
const matches = (name: string, words: string[]): boolean => {
  const n = fold(name);
  return words.every((w) => n.includes(w));
};

/** Files and folders whose name contains every word of the query. Best matches first. */
export async function searchFiles(scope: Scope, rawQuery: string, walkMs = WALK_MS): Promise<FileSearch> {
  const query = rawQuery.replace(/\*/g, ' ').trim(); // "*.pdf" means ".pdf"
  if (!query) throw new FilesError('bad_request', 'nothing to search for');
  const words = fold(query).split(/\s+/);
  const root = await realpath(scope.root);
  let partial = false;
  let paths = (await spotlight(root, query))
    .filter((p) => p.startsWith(root + path.sep))
    .map((p) => p.slice(root.length + 1))
    .filter((p) => pathAllowed(p) && !p.split('/').some((x) => SKIPPED_DIRS.has(x)));
  if (!paths.length) ({ found: paths, partial } = await walk(scope, words, walkMs));
  const q = fold(query);
  const rank = (p: string): number => {
    const n = fold(path.posix.basename(p));
    return n === q ? 0 : n.startsWith(`${q}.`) ? 1 : n.startsWith(q) ? 2 : 3;
  };
  const depth = (p: string): number => p.split('/').length;
  paths.sort((a, b) => rank(a) - rank(b) || depth(a) - depth(b) || a.localeCompare(b));
  if (paths.length > MAX_SEARCH_RESULTS) partial = true;
  const entries = (await mapLimit(paths.slice(0, MAX_SEARCH_RESULTS), 32, (p) => entry(scope, p))).filter((e) => e !== undefined);
  return { entries, ...(partial ? { partial: true } : {}) };
}

/** Every file under the chosen paths, with the names the receiver will see. Links inside folders are skipped. */
export async function collect(scope: Scope, paths: string[]): Promise<{ files: ManifestFile[]; bytes: number; skipped: number }> {
  const files: ManifestFile[] = [];
  const taken = new Set<string>();
  let bytes = 0;
  let size = 0;
  let skipped = 0;
  const add = (name: string, rel: string, st: { size: number; mtimeMs: number }): void => {
    files.push({ name, path: rel, size: st.size, mtime: Math.round(st.mtimeMs) });
    bytes += st.size;
    size += Buffer.byteLength(name) + Buffer.byteLength(rel) + 80;
    if (files.length > MAX_TRANSFER_FILES || size > MAX_MANIFEST_BYTES) {
      throw new FilesError('too_many', 'too many files for one transfer: zip the folder first, or pick part of it');
    }
  };
  async function descend(name: string, rel: string, abs: string): Promise<void> {
    const list = (await readdir(abs, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const d of list) {
      const childRel = join(rel, d.name);
      if (!nameAllowed(d.name) || d.isSymbolicLink() || (d.isDirectory() && SKIPPED_DIRS.has(d.name))) { skipped++; continue; }
      if (d.isDirectory()) await descend(`${name}/${d.name}`, childRel, path.join(abs, d.name)).catch(unreadable);
      else {
        const r = await scope.resolve(childRel).catch(() => undefined);
        if (r?.st.isFile()) add(`${name}/${d.name}`, childRel, r.st);
        else skipped++;
      }
    }
  }
  const unreadable = (err: unknown): void => {
    if (err instanceof FilesError) throw err;
    skipped++;
  };
  const chosen = [...new Set(paths)];
  for (const p of chosen) {
    const r = await scope.resolve(p);
    if (r.rel === '') throw new FilesError('bad_request', 'pick files or folders, not the whole home folder');
    // Two picks with the same name (a search can do that) must not end up as one file.
    const base = path.posix.basename(r.rel);
    let name = base;
    for (let i = 2; taken.has(fold(name)); i++) name = numbered(base, i);
    taken.add(fold(name));
    if (r.st.isDirectory()) await descend(name, r.rel, r.file);
    else add(name, r.rel, r.st);
  }
  if (!files.length) throw new FilesError('bad_request', 'there is nothing to send in there');
  return { files, bytes, skipped };
}

/** "a.tar.gz", 2 -> "a.tar (2).gz" */
export function numbered(name: string, n: number): string {
  const ext = path.extname(name);
  return `${name.slice(0, name.length - ext.length)} (${n})${ext}`;
}

/** Total size of the files under an absolute folder; a missing one is empty. */
export async function folderBytes(dir: string): Promise<number> {
  const list = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const sizes = await mapLimit(list, 16, async (d) => {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) return folderBytes(p);
    return d.isFile() ? stat(p).then((s) => s.size, () => 0) : 0;
  });
  return sizes.reduce((a, b) => a + b, 0);
}
