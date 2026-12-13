// Guards against stray taps and key auto-repeat in the pane controls (F22, F24).
import { useSyncExternalStore } from 'react';
import type { PaneId } from '@claudetrol/shared';
import type { AckEntry } from '../contracts';
import { useRerenderAt } from './util';

/** Covers the second tap of a double tap. */
export const SETTLE_MS = 450;
/**
 * Longest a pending send holds the controls. The layout doesn't move until the ack, so a later tap is
 * deliberate, and on a slow link ^C and Esc mustn't wait for the ack timeout.
 */
export const PENDING_HOLD_MS = 2000;

export interface SendGuard {
  /**
   * The composer is about to change height under the finger, or the pane was just opened (F32). With
   * `ack` (a send): hold the pane's controls while it's pending (at most PENDING_HOLD_MS) and SETTLE_MS
   * after it settles. Without: SETTLE_MS.
   */
  hold(pane: PaneId, ack?: Promise<AckEntry>): void;
  /** ms epoch when the hold on `pane` ends; 0 if it never had one. */
  heldUntil(pane: PaneId): number;
  subscribe(listener: () => void): () => void;
}

export function createSendGuard(now: () => number = Date.now): SendGuard {
  const until = new Map<PaneId, number>();
  /** The send whose ack ends the pane's hold. Every ack settles: ok, failed, timeout or disconnected. */
  const sends = new Map<PaneId, Promise<AckEntry>>();
  const listeners = new Set<() => void>();
  const set = (pane: PaneId, t: number) => {
    until.set(pane, t);
    for (const l of [...listeners]) l();
  };
  return {
    hold(pane, ack) {
      if (!ack) return set(pane, Math.max(until.get(pane) ?? 0, now() + SETTLE_MS));
      sends.set(pane, ack);
      set(pane, now() + PENDING_HOLD_MS);
      void ack.then(() => {
        if (sends.get(pane) !== ack) return;
        sends.delete(pane);
        set(pane, now() + SETTLE_MS);
      });
    },
    heldUntil: (pane) => until.get(pane) ?? 0,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

/** The Composer and openPane (F32) hold; QuickKeys, ModeControl and the Composer's own Send check. */
export const sendGuard = createSendGuard();

/** Whether `pane`'s controls are held now; re-renders when that changes. */
export function useHeld(pane: PaneId): boolean {
  const until = useSyncExternalStore(sendGuard.subscribe, () => sendGuard.heldUntil(pane));
  useRerenderAt(until);
  return until > Date.now();
}

export interface ComposerKey { key: string; metaKey: boolean; ctrlKey: boolean; repeat: boolean; isComposing: boolean }

/**
 * What a keydown in the composer does. Cmd/Ctrl+Enter sends, once per press: a held shortcut
 * auto-repeats, and a repeat must not pass the multi-line confirm (F24). Escape cancels the confirm.
 */
export function composerKey(e: ComposerKey, armed: boolean): 'send' | 'ignore' | 'disarm' | undefined {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.isComposing) return e.repeat ? 'ignore' : 'send';
  if (e.key === 'Escape' && armed) return 'disarm';
  return undefined;
}
