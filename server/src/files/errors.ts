import type { FilesErrorCode } from '@claudetrol/shared';

/** An error whose message is meant for the user, with a code the app and the agent CLI can act on. */
export class FilesError extends Error {
  constructor(readonly code: FilesErrorCode, message: string) {
    super(message);
    this.name = 'FilesError';
  }
}

/** The code and message to send for any error. File system errors lose their absolute path. */
export function describeError(err: unknown): { code: FilesErrorCode; error: string } {
  if (err instanceof FilesError) return { code: err.code, error: err.message };
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return { code: 'not_found', error: 'not found' };
  if (code === 'EACCES' || code === 'EPERM') return { code: 'denied', error: 'macOS did not allow reading it (see Privacy & Security > Files and Folders)' };
  if (code === 'ENOSPC') return { code: 'no_space', error: 'the disk is full' };
  if (code === 'EPIPE' || code === 'ECONNRESET') return { code: 'failed', error: 'the connection was lost' };
  // Node puts paths in many of its messages (ELOOP, ENAMETOOLONG, …), so only the code goes out.
  if (typeof code === 'string') return { code: 'failed', error: `it failed (${code})` };
  return { code: 'failed', error: err instanceof Error ? err.message.slice(0, 200) : 'failed' };
}

export function formatBytes(n: number): string {
  if (n < 1000) return `${Math.max(0, Math.round(n))} B`;
  const units = ['kB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = -1;
  do { v /= 1000; i++; } while (v >= 999.95 && i < units.length - 1);
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}
