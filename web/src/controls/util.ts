// Small helpers shared by the controls (B3). Nothing here is exported from controls/index.ts.
import { useEffect, useReducer } from 'react';
import { MAX_INPUT_BYTES } from '@claudetrol/shared';
import type { PaneInfo } from '@claudetrol/shared';
import type { AckEntry } from '../contracts';
import { useStore } from '../data';

// Claude sets the title to "✳ <topic>" when idle and a spinner glyph (braille or star family)
// while working. Strip those before display.
const LEADING_GLYPHS = /^[\s⠀-⣿·✢✳✴✶✷✸✹✺✻✽◐-◓]+/u;

export function cleanTitle(title: string): string {
  return title.replace(LEADING_GLYPHS, '').trim();
}

export function paneLabel(pane: PaneInfo | undefined, fallback: string): string {
  if (!pane) return fallback;
  return cleanTitle(pane.title) || pane.target || pane.id;
}

/** The target to show beside paneLabel(): a program sets its pane's title, never its target (F17). */
export function paneTarget(pane: PaneInfo | undefined, label: string): string | undefined {
  return pane?.target && pane.target !== label ? pane.target : undefined;
}

/** UTF-8 byte length without allocating (lone surrogates count as U+FFFD, like TextEncoder). */
export function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

export function formatBytes(n: number): string {
  return n < 1024 ? `${n} B` : `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KiB`;
}

export function describeAckError(e: AckEntry): string {
  switch (e.error) {
    case 'not connected': return 'Not connected, nothing was sent';
    case 'disconnected': return 'Connection dropped before the server confirmed';
    case 'timeout': return 'No confirmation from the server (timed out)';
    case 'too long': return `Too long (max ${formatBytes(MAX_INPUT_BYTES)})`;
    case 'unknown pane': return 'That pane no longer exists';
    case undefined:
    case '': return 'Failed';
    default: return `Failed: ${e.error}`;
  }
}

/** True while the socket is open (primitive selector, so no re-render on every message). */
export function useIsOpen(): boolean {
  return useStore((s) => s.conn.status === 'open');
}

/** Re-render once at `at` (ms epoch), for time-boxed UI such as flashes and error lines. */
export function useRerenderAt(at: number | undefined): void {
  const [, bump] = useReducer((x: number) => x + 1, 0);
  useEffect(() => {
    if (at === undefined) return;
    const ms = at - Date.now();
    if (ms <= 0) return;
    const t = window.setTimeout(bump, ms + 20);
    return () => window.clearTimeout(t);
  }, [at]);
}

/** Whole seconds left until `until` (ms epoch), rounded up; 0 once it has passed, or with no `until`. */
export function secondsLeft(until: number | undefined, now: number): number {
  return until === undefined ? 0 : Math.max(0, Math.ceil((until - now) / 1000));
}

/** When secondsLeft(until, ·) next changes (stable within a second); undefined once it has reached 0. */
export function nextTick(until: number | undefined, now: number): number | undefined {
  if (until === undefined || until <= now) return undefined;
  return now + ((until - now) % 1000 || 1000);
}

/** secondsLeft(until), re-rendering once per second until it reaches 0 and not after (F24). */
export function useCountdown(until: number | undefined): number {
  const now = Date.now();
  useRerenderAt(nextTick(until, now));
  return secondsLeft(until, now);
}

/** Vibrate if the device can (iOS Safari can't); never throws. */
export function buzz(pattern: number | number[]): void {
  try {
    navigator.vibrate?.(pattern);
  } catch {
    /* unsupported or blocked */
  }
}

/** pointerdown/mousedown handler that keeps focus (and the soft keyboard) on the composer. */
export function keepFocus(e: { preventDefault(): void }): void {
  e.preventDefault();
}
