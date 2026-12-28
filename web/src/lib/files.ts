// P16: small pure helpers for the files view.
import type { SpaceInfo, Transfer } from '@claudetrol/shared';

/** The folder received files land in, at the top of each Mac's home folder. */
export const INBOX = 'claudetrol-inbox';

export function formatBytes(n: number): string {
  if (!(n >= 1000)) return `${Math.max(0, Math.round(n || 0))} B`;
  const units = ['kB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = -1;
  do { v /= 1000; i++; } while (v >= 999.95 && i < units.length - 1);
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

/** Breadcrumbs below the home folder: "a/b" -> a, a/b. */
export function crumbs(path: string): { name: string; path: string }[] {
  const parts = path.split('/').filter(Boolean);
  return parts.map((name, i) => ({ name, path: parts.slice(0, i + 1).join('/') }));
}

/** Something received, so it may be deleted from here: inside the inbox, below the device's folder. */
export const isReceived = (path: string): boolean => path.startsWith(`${INBOX}/`) && path.split('/').filter(Boolean).length > 2;

export const isActive = (t: Transfer): boolean => t.endedAt === undefined;

export function percent(t: Transfer): number {
  return t.bytes > 0 ? Math.min(100, Math.floor((t.done / t.bytes) * 100)) : t.state === 'done' ? 100 : 0;
}

export function transferPhrase(t: Transfer): string {
  switch (t.state) {
    case 'queued': return 'Waiting for its turn';
    case 'waiting': return `Waiting for ${t.to} to accept`;
    case 'sending': return `${formatBytes(t.done)} of ${formatBytes(t.bytes)}`;
    // A note on a finished transfer: the receiver took only some of it.
    case 'done': return t.error ? `Done · ${formatBytes(t.done)} of ${formatBytes(t.bytes)}: ${t.error}` : `Done · ${formatBytes(t.bytes)}`;
    case 'cancelled': return 'Cancelled';
    case 'failed': return t.error ? `Failed: ${t.error}` : 'Failed';
  }
}

/** Shares of the received-files limit, in percent: already used, and what this transfer adds. */
export function spaceBar(s: SpaceInfo, adding: number): { used: number; adding: number } {
  // The disk can be the tighter limit; then the bar is about what the disk still allows.
  const total = Math.max(1, Math.min(s.cap, s.used + Math.max(0, s.free - s.keepFree)));
  const used = Math.min(100, (s.used / total) * 100);
  return { used, adding: Math.min(100 - used, (adding / total) * 100) };
}
