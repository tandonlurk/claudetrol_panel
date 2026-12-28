// P12: the user's images and sounds for party mode, from one flat folder. Read-only, and only files
// whose name, extension, size and real location all pass are listed or served.
import { readdir, realpath, stat } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MEME_IMAGE_EXTENSIONS, MEME_SOUND_EXTENSIONS } from '@claudetrol/shared';

export const MAX_MEME_BYTES = 20 * 1024 * 1024;
export const MAX_MEME_FILES = 100;

const EXTENSIONS: ReadonlySet<string> = new Set([...MEME_IMAGE_EXTENSIONS, ...MEME_SOUND_EXTENSIONS]);
// Letters (with their combining marks: macOS stores accents decomposed), digits, spaces and . _ - ( ).
const NAME = /^[\p{L}\p{M}\p{N} ._()-]{1,200}$/u;

/** <repo root>/memes, wherever the server is started from; CLAUDETROL_MEMES_DIR overrides. */
export function defaultMemesDir(): string {
  const override = process.env.CLAUDETROL_MEMES_DIR;
  return override ? path.resolve(override) : fileURLToPath(new URL('../../memes', import.meta.url));
}

const hasMemeExtension = (name: string): boolean => EXTENSIONS.has(path.extname(name).toLowerCase());

/** A bare file name we're willing to serve: no path, not hidden, an allowed extension. */
export function isMemeName(name: string): boolean {
  return NAME.test(name) && !name.startsWith('.') && !name.includes('..') && hasMemeExtension(name);
}

export interface Meme {
  /** The real path, inside the folder. */
  file: string;
  st: Stats;
}

/** The file `name` in `dir`, or undefined if it isn't there or may not be served. */
export async function findMeme(dir: string, name: string): Promise<Meme | undefined> {
  if (!isMemeName(name)) return undefined;
  try {
    const root = await realpath(dir);
    const file = await realpath(path.join(root, name));
    // A symlink may only point at another servable file in the same folder.
    if (path.dirname(file) !== root || !isMemeName(path.basename(file))) return undefined;
    const st = await stat(file);
    return st.isFile() && st.size <= MAX_MEME_BYTES ? { file, st } : undefined;
  } catch {
    return undefined;
  }
}

export interface MemeScan {
  /** Servable names, sorted, at most MAX_MEME_FILES. */
  files: string[];
  /** Images and sounds left out: a name, size or link that isn't allowed, or past the file limit. */
  skipped: number;
}

/** A missing or unreadable folder is an empty one. */
export async function scanMemes(dir: string): Promise<MemeScan> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return { files: [], skipped: 0 };
  }
  const files: string[] = [];
  let skipped = 0;
  for (const name of names.filter((n) => !n.startsWith('.') && hasMemeExtension(n)).sort()) {
    if (files.length < MAX_MEME_FILES && (await findMeme(dir, name))) files.push(name);
    else skipped++;
  }
  return { files, skipped };
}
