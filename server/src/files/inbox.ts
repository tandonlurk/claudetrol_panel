// P16: where received files go: <inbox>/<device>/. A file is written under .partial and moved into place when
// it is complete, never over an existing one.
import { randomUUID } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { link, lstat, mkdir, realpath, rm, unlink, utimes } from 'node:fs/promises';
import path from 'node:path';
import type { WriteStream } from 'node:fs';
import { numbered } from './browse';
import { FilesError } from './errors';

/** One path component that is safe to create, whatever the sender called it. */
export function safeComponent(raw: string): string {
  let n = raw.normalize('NFC').replace(/[\0-\x1f\x7f:/\\]/g, '_').replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  if (n.startsWith('.')) n = `_${n.slice(1)}`; // also '.' and '..'
  if (Buffer.byteLength(n) > 200) {
    const ext = path.extname(n).slice(0, 20);
    // Cut first: dropping one character at a time from a very long name is quadratic (F57).
    const stem = [...n.slice(0, n.length - path.extname(n).length).slice(0, 200)];
    while (stem.length && Buffer.byteLength(stem.join('') + ext) > 200) stem.pop();
    n = stem.join('') + ext;
  }
  return n || 'file';
}

/** "photos/2024/a.jpg" as safe components. */
export function safeName(raw: string): string[] {
  const parts = raw.split('/').filter((p) => p !== '' && p !== '.').map(safeComponent);
  if (parts.length > 40) throw new FilesError('bad_request', 'folder nesting is too deep');
  return parts.length ? parts : ['file'];
}

export interface Partial { file: string; stream: WriteStream }

/** One transfer's place in the inbox. */
export interface Landing {
  begin(): Promise<Partial>;
  /** Moves a complete partial file to its place. */
  commit(p: Partial, name: string, mtime?: number): Promise<void>;
  discard(p: Partial): Promise<void>;
  /** What was saved, top level only, absolute. */
  saved(): string[];
}

export interface Inbox {
  readonly dir: string;
  landing(from: string): Landing;
  /** Deletes something the user received. `abs` must be inside the inbox. */
  remove(abs: string): Promise<void>;
  /** Drops what an earlier run left half received. */
  clean(): Promise<void>;
}

export function createInbox(dir: string): Inbox {
  const partials = path.join(dir, '.partial');
  return {
    dir,
    landing(from) {
      const base = path.join(dir, safeComponent(from));
      // `from` is the sender's choice: whatever it says, it names one folder directly in the inbox (F50).
      if (path.dirname(base) !== path.resolve(dir)) throw new FilesError('denied', 'not a device name');
      /** Top-level name as sent -> where it went, so one folder's files stay together. */
      const tops = new Map<string, string>();
      const saved = new Set<string>();
      return {
        async begin() {
          await mkdir(partials, { recursive: true, mode: 0o700 });
          const file = path.join(partials, `${randomUUID()}.part`);
          const stream = createWriteStream(file, { flags: 'wx', mode: 0o600 });
          await new Promise<void>((resolve, reject) => { stream.once('open', () => resolve()); stream.once('error', reject); });
          return { file, stream };
        },
        async commit(p, name, mtime) {
          if (mtime !== undefined && mtime > 0 && Number.isFinite(mtime)) {
            await utimes(p.file, new Date(), new Date(mtime)).catch(() => {});
          }
          const [top, ...rest] = safeName(name);
          await mkdir(base, { recursive: true, mode: 0o700 });
          let topDir = tops.get(top!);
          if (rest.length && topDir === undefined) {
            topDir = top!;
            for (let i = 2; ; i++) {
              try {
                await mkdir(path.join(base, topDir), { mode: 0o700 }); // not recursive: it has to be new
                break;
              } catch (e) {
                if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
                topDir = `${top} (${i})`;
              }
            }
            tops.set(top!, topDir);
          }
          const folder = rest.length ? path.join(base, topDir!, ...rest.slice(0, -1)) : base;
          await mkdir(folder, { recursive: true, mode: 0o700 });
          const want = rest.length ? rest.at(-1)! : top!;
          for (let i = 1; ; i++) {
            const target = path.join(folder, i === 1 ? want : numbered(want, i));
            try {
              await link(p.file, target); // unlike rename, fails if the name is taken
              saved.add(rest.length ? path.join(base, topDir!) : target);
              break;
            } catch (e) {
              if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || i > 10_000) throw e;
            }
          }
          await unlink(p.file);
        },
        async discard(p) {
          p.stream.destroy();
          await rm(p.file, { force: true });
        },
        saved: () => [...saved],
      };
    },
    async remove(abs) {
      const root = await realpath(dir);
      // The folder it's in must really be in the inbox; the item itself may be a link, which is only unlinked.
      const parent = await realpath(path.dirname(abs));
      const target = path.join(parent, path.basename(abs));
      if (target === root || !target.startsWith(root + path.sep)) throw new FilesError('denied', 'only received files can be deleted here');
      await lstat(target);
      await rm(target, { recursive: true });
    },
    async clean() {
      if (existsSync(partials)) await rm(partials, { recursive: true, force: true });
    },
  };
}
