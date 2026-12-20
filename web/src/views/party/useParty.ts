// Party mode state for the layout view: the saved toggle, the wake lock, the fading header and horns.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { PaneId } from '@claudetrol/shared';
import type { Mood } from '../../lib/party';
import { playHorn, type HornKind } from '../../lib/sound';

const KEY = 'ct.party';
const HEADER_MS = 4000;

/** Off until the user turns it on ("1"). */
function load(): boolean {
  try {
    return localStorage.getItem(KEY) === '1';
  } catch {
    return false; // storage blocked
  }
}

export function usePartyToggle(): [boolean, () => void] {
  const [on, setOn] = useState(load);
  const toggle = useCallback(() => {
    setOn((v) => {
      try {
        localStorage.setItem(KEY, v ? '0' : '1');
      } catch {
        // The choice still holds for this page load.
      }
      return !v;
    });
  }, []);
  return [on, toggle];
}

/** Keeps the screen on while `active`, where the browser can. */
export function useWakeLock(active: boolean): void {
  useEffect(() => {
    if (!active || !('wakeLock' in navigator)) return;
    let lock: WakeLockSentinel | undefined;
    let pending = false;
    let stopped = false;
    // The browser drops the lock when the page is hidden, and may refuse one without a tap.
    const acquire = async () => {
      if (stopped || pending || document.visibilityState !== 'visible' || (lock && !lock.released)) return;
      pending = true;
      try {
        const next = await navigator.wakeLock.request('screen');
        if (stopped) void next.release().catch(() => {});
        else lock = next;
      } catch {
        // Refused (low battery, not allowed yet). The next tap or return to the page tries again.
      } finally {
        pending = false;
      }
    };
    const retry = () => void acquire();
    retry();
    document.addEventListener('visibilitychange', retry);
    window.addEventListener('pointerup', retry);
    return () => {
      stopped = true;
      document.removeEventListener('visibilitychange', retry);
      window.removeEventListener('pointerup', retry);
      void lock?.release().catch(() => {});
    };
  }, [active]);
}

/** `hidden` turns true after a few seconds without `poke`, unless the header is pinned. */
export function useFadingHeader(active: boolean, pinned: boolean): { hidden: boolean; poke: () => void } {
  const [idle, setIdle] = useState(false);
  const [pokes, setPokes] = useState(0);
  const poke = useCallback(() => {
    setIdle(false);
    setPokes((n) => n + 1);
  }, []);
  useEffect(() => {
    setIdle(false);
    if (!active || pinned) return;
    const timer = window.setTimeout(() => setIdle(true), HEADER_MS);
    return () => window.clearTimeout(timer);
  }, [active, pinned, pokes]);
  useEffect(() => {
    if (!active) return;
    window.addEventListener('keydown', poke);
    return () => window.removeEventListener('keydown', poke);
  }, [active, poke]);
  return { hidden: active && !pinned && idle, poke };
}

const LOUDEST: readonly HornKind[] = ['needs', 'ready', 'error'];

/** Honks when a pane's mood changes into ready, needs or error. What was already so at first sight is quiet. */
export function useHorns(moods: ReadonlyMap<PaneId, Mood>, active: boolean, sounds: readonly string[]): void {
  const seen = useRef(new Map<PaneId, Mood>());
  useEffect(() => {
    const changed = new Set<Mood>();
    for (const [id, mood] of moods) {
      const before = seen.current.get(id);
      if (before !== undefined && before !== mood) changed.add(mood);
      seen.current.set(id, mood);
    }
    const horn = LOUDEST.find((k) => changed.has(k));
    // The user's sounds replace the air horns, not the sad trombone.
    if (horn && active) playHorn(horn, horn === 'error' ? [] : sounds);
  }, [moods, active, sounds]);
}
