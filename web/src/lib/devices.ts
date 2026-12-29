// P19, P20: signed-in devices and other Macs, in words. Pure.
import type { DeviceList, LinkedMac, PairState, SignedInDevice, TunnelState } from '@claudetrol/shared';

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

// ---------- Macs (P20) ----------

const sentence = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

export function macDetail(m: LinkedMac): string {
  if (m.status === 'online') return 'Connected';
  if (m.status === 'connecting') return 'Connecting…';
  return m.error ? sentence(m.error) : m.status === 'unauthorized' ? 'It refused the connection' : 'Offline';
}

/** "482 913" */
export const codeGroups = (code: string): string => code.replace(/^(\d{3})(\d{3})$/, '$1 $2');

/** How long to look before suggesting what might be wrong. */
export const NOBODY_MS = 8000;

/** What a button in the "Add a Mac" card says, and what it asks the server for. */
export interface PairButton { label: string; act: 'open' | 'close' | 'confirm' | 'cancel'; /** Then go to the panes. */ leave?: true }
export interface PairCard {
  title: string;
  text?: string;
  /** Shown large, for comparing. */
  code?: string;
  /** Something is under way, and nothing is asked of this person. */
  busy?: true;
  tone?: 'ok' | 'err';
  no: PairButton;
  yes?: PairButton;
}

const CLOSE: PairButton = { label: 'Close', act: 'close' };
const CANCEL: PairButton = { label: 'Cancel', act: 'cancel' };

/** The card for each state of adding a Mac. */
export function pairCard(pair: PairState): PairCard {
  const other = pair.mac ?? 'the other Mac';
  const adding = pair.role !== 'added';
  const code = pair.code ? { code: codeGroups(pair.code) } : {};
  switch (pair.step) {
    case 'looking':
      return { title: 'Add a Mac', no: CLOSE };
    case 'connecting':
      return { title: `Connecting to ${other}…`, busy: true, text: 'Both Macs show a code next.', no: CANCEL };
    case 'compare':
      return adding ? {
        title: `Is this code also on ${other}?`, ...code,
        text: `If it is, ${other}’s panes will show up in this panel. If the codes differ, cancel: someone else on your network may be in between.`,
        no: CANCEL, yes: { label: 'It matches', act: 'confirm' },
      } : {
        title: `${other} wants to add this Mac`, ...code,
        text: `It will be able to see and type into this Mac’s terminals. Allow it only if ${other} shows the same code.`,
        no: { label: 'Don’t allow', act: 'cancel' }, yes: { label: 'Allow', act: 'confirm' },
      };
    case 'waiting':
      return {
        title: adding ? `Now tap Allow on ${other}` : `Now tap “It matches” on ${other}`, ...code, busy: true,
        text: 'Waiting for its answer…', no: CANCEL,
      };
    case 'done':
      return adding
        ? { title: `${other} is in your panel now`, tone: 'ok', no: { label: 'Add another', act: 'open' }, yes: { label: 'Open the panel', act: 'close', leave: true } }
        : { title: `${other} can show this Mac’s panes now`, tone: 'ok', text: 'You can remove it here at any time.', no: CLOSE };
    case 'failed':
      return { title: 'That didn’t work', tone: 'err', text: sentence(pair.error ?? 'something went wrong').replace(/[^.!?]$/, '$&.'), no: CLOSE, yes: { label: 'Try again', act: 'open' } };
  }
}

/** Both Macs reach each other through their tunnels, so adding one needs ours. Undefined once it's up. */
export function pairNeeds(tunnel: TunnelState): string | undefined {
  if (tunnel === 'up') return undefined;
  if (tunnel === 'off') return 'Claudetrol is running for this Mac only, so other Macs can’t reach it.';
  return tunnel === 'retrying' ? 'No connection to the outside yet. Trying again, which can take a few minutes.' : 'Opening a secure address first…';
}
