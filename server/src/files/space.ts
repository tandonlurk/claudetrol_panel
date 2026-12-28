// P16: may a transfer of this size land here? LocalSend itself never asks.
import { mkdir, statfs } from 'node:fs/promises';
import type { SpaceInfo } from '@claudetrol/shared';
import { folderBytes } from './browse';
import { FilesError, formatBytes } from './errors';

export interface Limits { maxInboxBytes: number; keepFreeBytes: number }

export interface Reservation {
  /** Bytes that arrived: they now count as used on the disk instead. */
  arrived(n: number): void;
  release(): void;
}

export interface Space {
  info(): Promise<SpaceInfo>;
  /** Throws `no_space`, or sets the bytes aside until released. */
  reserve(bytes: number): Promise<Reservation>;
}

/** Why `bytes` don't fit, or undefined when they do. */
export function spaceProblem(s: SpaceInfo, bytes: number, where: string): string | undefined {
  if (bytes <= s.available) return undefined;
  const need = `Not enough room on ${where}: this needs ${formatBytes(bytes)} and ${formatBytes(s.available)} is available`;
  return s.free - s.keepFree < s.cap - s.used
    ? `${need} (${formatBytes(s.free)} free on the disk, ${formatBytes(s.keepFree)} of it kept free).`
    : `${need} (received files use ${formatBytes(s.used)} of ${formatBytes(s.cap)}).`;
}

export function createSpace(opts: {
  inbox: string;
  /** Read at every check, so a changed limit needs no restart. */
  limits: () => Limits;
  /** This Mac's name, for messages. */
  name: string;
  /** Tests: free bytes on the disk. */
  freeBytes?: (dir: string) => Promise<number>;
}): Space {
  const { inbox, limits, name } = opts;
  const freeBytes = opts.freeBytes ?? (async (dir) => {
    const s = await statfs(dir);
    return s.bavail * s.bsize;
  });
  let reserved = 0;
  let last: Promise<unknown> = Promise.resolve();

  async function info(): Promise<SpaceInfo> {
    await mkdir(inbox, { recursive: true, mode: 0o700 });
    const { maxInboxBytes: cap, keepFreeBytes: keepFree } = limits();
    const [free, used] = await Promise.all([freeBytes(inbox), folderBytes(inbox)]);
    const available = Math.max(0, Math.min(free - keepFree, cap - used) - reserved);
    return { free, keepFree, used, cap, available, inbox };
  }

  return {
    info,
    reserve(bytes) {
      // One at a time: two transfers must not both be promised the same room.
      const mine = last.then(async () => {
        const problem = spaceProblem(await info(), bytes, name);
        if (problem) throw new FilesError('no_space', problem);
        reserved += bytes;
        let left = bytes;
        const take = (n: number): void => {
          const d = Math.min(left, n);
          left -= d;
          reserved -= d;
        };
        return { arrived: take, release: () => take(left) };
      });
      last = mine.catch(() => {});
      return mine;
    },
  };
}
