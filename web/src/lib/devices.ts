// P19: signed-in devices, in words. Pure.
import type { DeviceList, SignedInDevice } from '@claudetrol/shared';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** "just now", "5 min ago", "3 h ago", "2 days ago". The server's clock may be a little ahead of ours. */
export function ago(at: number, now: number): string {
  const ms = Math.max(0, now - at);
  if (ms < MIN) return 'just now';
  if (ms < HOUR) return `${Math.floor(ms / MIN)} min ago`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)} h ago`;
  const days = Math.floor(ms / DAY);
  return days === 1 ? '1 day ago' : `${days} days ago`;
}

export function deviceDetail(d: SignedInDevice, now: number): string {
  if (d.type === 'script') return `A script, or another Mac’s panel · signed in ${ago(d.signedInAt, now)}`;
  return [d.browser, d.current || d.online ? 'open now' : `last seen ${ago(d.lastSeen, now)}`].filter(Boolean).join(' · ');
}

/** The newest sign-in from another browser: when it changes, the link on screen has probably been used. */
export function newestOther(list: DeviceList | undefined): SignedInDevice | undefined {
  return list?.devices.find((d) => !d.current && d.type !== 'script');
}

/** What signed in since `known` was taken, newest first. */
export function arrivals(list: DeviceList, known: ReadonlySet<string>): SignedInDevice[] {
  return list.devices.filter((d) => !d.current && d.type !== 'script' && !known.has(d.id));
}

export const hasPhone = (list: DeviceList | undefined): boolean =>
  !!list?.devices.some((d) => d.type === 'phone' || d.type === 'tablet');

/** "7:42" */
export function clock(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** An SVG path of the dark squares, one rectangle per run, moved in by the quiet zone. */
export function qrPath(rows: readonly string[], margin: number): string {
  let d = '';
  rows.forEach((row, y) => {
    for (let x = row.indexOf('1'); x >= 0;) {
      const end = row.indexOf('0', x);
      const len = (end < 0 ? row.length : end) - x;
      d += `M${x + margin} ${y + margin}h${len}v1h-${len}z`;
      x = row.indexOf('1', x + len);
    }
  });
  return d;
}
