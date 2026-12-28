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
/** Spotlight hits that are ranked. Ranking runs on the main thread, so a broad search must not grow it. */
const MAX_SEARCH_HITS = 5000;
/** Once another search is waiting, the running one gets this long in all. */
const SHARE_MS = 2000;
/** The longest a search runs. */
const SEARCH_MS = 11_000;
/** After being told to stop, this long to look up what it found; then it answers without the rest. */
const GRACE_MS = 1000;
/** Searches waiting their turn; beyond this the oldest, likely typed over by now, is dropped. */
const MAX_WAITING = 4;
/** Reading the folders of a transfer. A request is given up after 20 s anyway. */
const COLLECT_MS = 15_000;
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
async function mapLimit<T, R>(items: readonly T[], n: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!, i);
    }
  }));
  return out;
}

export async function listDir(scope: Scope, rel: string): Promise<FileListing> {
  const dir = await scope.resolve(rel);
  if (!dir.st.isDirectory()) throw new FilesError('bad_request', 'not a folder');
  const names = await scope.names(dir);
  const shown = names.filter((n) => pathAllowed(join(dir.rel, n))).sort((a, b) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' }));
  const cut = shown.slice(0, MAX_LISTED_ENTRIES);
  const entries = (await mapLimit(cut, 32, (n) => entry(scope, join(dir.rel, n)))).filter((e) => e !== undefined);
  entries.sort((a, b) => Number(b.dir) - Number(a.dir)); // folders first; stable, so still by name
  return {
    path: dir.rel, entries, hidden: names.length - shown.length + (cut.length - entries.length),
    ...(shown.length > cut.length ? { truncated: true } : {}),
  };
}

function spotlight(root: string, query: string, signal: AbortSignal): Promise<{ paths: string[]; cut: boolean }> {
  return new Promise((resolve) => {
    execFile('/usr/bin/mdfind', ['-0', '-onlyin', root, '-name', query],
      { timeout: SPOTLIGHT_MS, maxBuffer: 4 * 1024 * 1024, signal },
      (err, out) => { // on an error: whatever came, or nothing
        const paths = out.split('\0');
        if (err) paths.pop(); // the last one may be half a path
        resolve({ paths: paths.filter((p) => p.startsWith('/')), cut: err !== null });
      });
  });
}

/** The slow way, for folders Spotlight doesn't index. Breadth first, so shallow matches come before the time is up. */
async function walk(scope: Scope, words: string[], ms: number, cut: AbortSignal): Promise<{ found: string[]; partial: boolean }> {
  const found: string[] = [];
  const until = Date.now() + ms;
  let level = [''];
  while (level.length) {
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 16) {
      if (cut.aborted || Date.now() > until || found.length >= MAX_SEARCH_RESULTS * 2) return { found: [...found], partial: true };
      await unless(cut, Promise.all(level.slice(i, i + 16).map(async (rel) => {
        const list = await readdir(path.join(scope.root, rel), { withFileTypes: true }).catch(() => []);
        for (const d of list) {
          const p = join(rel, d.name);
          if (!pathAllowed(p)) continue;
          if (matches(d.name, words)) found.push(p);
          if (d.isDirectory() && !SKIPPED_DIRS.has(d.name)) next.push(p);
        }
      })), []);
    }
    level = next;
  }
  return { found: [...found], partial: cut.aborted }; // a copy: a folder read given up on may still add to it
}

/** What `work` gives, or `instead` once `signal` fires: a disk call that never returns must not hold the turn. */
function unless<T>(signal: AbortSignal, work: Promise<T>, instead: T): Promise<T> {
  return new Promise((resolve, reject) => {
    const give = (): void => resolve(instead);
    if (signal.aborted) give();
    else signal.addEventListener('abort', give, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', give));
  });
}

const fold = (s: string): string => s.normalize('NFC').toLowerCase();
const matches = (name: string, words: string[]): boolean => {
  const n = fold(name);
  return words.every((w) => n.includes(w));
};

interface Turn {
  cut: AbortController;
  since: number;
  timer?: NodeJS.Timeout;
}
let turn: Turn | undefined;
const waiting: { go: () => void; drop: (err: FilesError) => void }[] = [];

function hurry(): void {
  const t = turn;
  if (t && waiting.length) t.timer ??= setTimeout(() => t.cut.abort(), Math.max(0, t.since + SHARE_MS - Date.now()));
}

/**
 * One search at a time. `cut` fires when this one has to make way or has run long enough: stop looking.
 * `stop` follows it: stop waiting for anything and answer.
 */
async function inTurn<T>(run: (cut: AbortSignal, stop: AbortSignal) => Promise<T>): Promise<T> {
  if (turn) {
    await new Promise<void>((go, drop) => {
      waiting.push({ go, drop });
      if (waiting.length > MAX_WAITING) waiting.shift()!.drop(new FilesError('failed', 'too many searches at once: try again'));
      hurry();
    });
  }
  const mine: Turn = { cut: new AbortController(), since: Date.now() };
  turn = mine;
  hurry();
  const stop = new AbortController();
  let grace: NodeJS.Timeout | undefined;
  mine.cut.signal.addEventListener('abort', () => { grace = setTimeout(() => stop.abort(), GRACE_MS); });
  const limit = setTimeout(() => mine.cut.abort(), SEARCH_MS);
  try {
    return await run(mine.cut.signal, stop.signal);
  } finally {
    clearTimeout(mine.timer);
    clearTimeout(limit);
    clearTimeout(grace);
    const next = waiting.shift();
    if (next) next.go(); // `turn` stays taken until it has started
    else turn = undefined;
  }
}

/** Files and folders whose name contains every word of the query. Best matches first. */
export async function searchFiles(scope: Scope, rawQuery: string, walkMs = WALK_MS): Promise<FileSearch> {
  const query = rawQuery.replace(/\*/g, ' ').trim(); // "*.pdf" means ".pdf"
  if (!query) throw new FilesError('bad_request', 'nothing to search for');
  return inTurn((cut, stop) => search(scope, query, walkMs, cut, stop));
}

async function search(scope: Scope, query: string, walkMs: number, cut: AbortSignal, stop: AbortSignal): Promise<FileSearch> {
  const q = fold(query);
  const words = q.split(/\s+/);
  const root = await unless(cut, realpath(scope.root), '');
  if (!root) return { entries: [], partial: true };
  const rank = (p: string): number => {
    const n = fold(path.posix.basename(p));
    return n === q ? 0 : n.startsWith(`${q}.`) ? 1 : n.startsWith(q) ? 2 : 3;
  };
  let partial = false;
  async function best(paths: string[]): Promise<{ entries: FileEntry[]; more: boolean }> {
    const sorted = paths.map((p) => ({ p, rank: rank(p), depth: p.split('/').length }))
      .sort((a, b) => a.rank - b.rank || a.depth - b.depth || a.p.localeCompare(b.p));
    const top = sorted.slice(0, MAX_SEARCH_RESULTS);
    const entries: (FileEntry | undefined)[] = [];
    await unless(stop, mapLimit(top, 32, async ({ p }, i) => {
      if (!stop.aborted) entries[i] = await entry(scope, p);
    }), []);
    if (stop.aborted) partial = true;
    return { entries: entries.filter((e) => e !== undefined), more: sorted.length > MAX_SEARCH_RESULTS };
  }

  const spot = await unless(stop, spotlight(root, query, cut), { paths: [], cut: true });
  partial = spot.cut;
  const hits: string[] = [];
  let extra = MAX_SEARCH_RESULTS; // exact names past the cap, so that a broad search still finds them
  for (const abs of spot.paths) {
    if (!abs.startsWith(root + path.sep)) continue;
    const p = abs.slice(root.length + 1);
    const full = hits.length >= MAX_SEARCH_HITS;
    if (full) {
      partial = true;
      if (!extra) break;
      if (rank(p) > 1) continue;
    }
    if (p.split('/').some((x) => SKIPPED_DIRS.has(x)) || !pathAllowed(p)) continue;
    hits.push(p);
    if (full) extra--;
  }
  let res = await best(hits);
  // Decided after the refused hits are gone: skipping the walk for them would show in the time it takes.
  if (!res.entries.length) {
    const walked = await walk(scope, words, walkMs, cut);
    partial = walked.partial;
    res = await best(walked.found);
  }
  return { entries: res.entries, ...(partial || res.more ? { partial: true } : {}) };
}

/** Every file under the chosen paths, with the names the receiver will see. Links inside folders are skipped. */
export async function collect(scope: Scope, paths: string[], ms = COLLECT_MS): Promise<{ files: ManifestFile[]; bytes: number; skipped: number }> {
  const files: ManifestFile[] = [];
  const taken = new Set<string>();
  let bytes = 0;
  let size = 0;
  let skipped = 0;
  const until = Date.now() + ms;
  const root = await realpath(scope.root);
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
      if (Date.now() > until) throw new FilesError('too_many', 'that takes too long to read: pick part of it');
      const childRel = join(rel, d.name);
      if (!nameAllowed(d.name, d.isDirectory()) || d.isSymbolicLink() || (d.isDirectory() && SKIPPED_DIRS.has(d.name))) { skipped++; continue; }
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
    if (r.file === root) throw new FilesError('bad_request', 'pick files or folders, not the whole home folder');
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
