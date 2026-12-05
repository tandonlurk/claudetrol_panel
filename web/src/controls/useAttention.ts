import { useEffect } from 'react';
import type { ClaudeState, PaneId, PaneInfo } from '@claudetrol/shared';
import type { ConnStatus } from '../contracts';
import { commands, store } from '../data';
import { buzz } from './util';

const DEDUPE_MS = 3000;
const FLASH_MS = 1300;
const BASE_TITLE = 'Claudetrol';

type BadgeNavigator = Navigator & {
  setAppBadge?: (n?: number) => Promise<void>;
  clearAppBadge?: () => Promise<void>;
};

function setBadge(n: number): void {
  const nav = navigator as BadgeNavigator;
  try {
    const p = n ? nav.setAppBadge?.(n) : nav.clearAppBadge?.();
    void p?.catch(() => {});
  } catch {
    /* Badging API missing or not allowed */
  }
}

let flashTimer: number | undefined;
function flashBody(): void {
  const b = document.body;
  b.classList.remove('ctl-attn-flash');
  void b.offsetWidth; // restart the animation
  b.classList.add('ctl-attn-flash');
  window.clearTimeout(flashTimer);
  flashTimer = window.setTimeout(() => b.classList.remove('ctl-attn-flash'), FLASH_MS);
}

/**
 * Title badge "(n) Claudetrol", app badge, and vibrate + screen-edge flash when a pane starts
 * needing input. Talks to the store directly, so it never re-renders the App that calls it.
 */
export function useAttention(): void {
  useEffect(watchAttention, []);
}

/** The effect behind useAttention: starts watching and returns the cleanup. */
export function watchAttention(): () => void {
  let lastPanes: PaneInfo[] | undefined;
  let lastStatus: ConnStatus | undefined;
  let lastCount = -1;
  /** Becomes true at the first pane list seen while connected; that list only sets the baseline. */
  let primed = false;
  const prevState = new Map<PaneId, ClaudeState | undefined>();
  const lastAlert = new Map<PaneId, number>();

  const alert = (pane: PaneId) => {
    const now = Date.now();
    if (now - (lastAlert.get(pane) ?? -Infinity) < DEDUPE_MS) return;
    lastAlert.set(pane, now);
    buzz([200, 100, 200]);
    flashBody();
  };

  const check = () => {
    const { panes, conn } = store.getState();
    if (panes === lastPanes && conn.status === lastStatus) return;
    lastPanes = panes;
    lastStatus = conn.status;

    const n = panes.filter((p) => p.claude?.state === 'needs_input').length;
    if (n !== lastCount) {
      lastCount = n;
      document.title = n ? `(${n}) ${BASE_TITLE}` : BASE_TITLE;
      setBadge(n);
    }

    if (!primed) {
      if (conn.status !== 'open') return;
      primed = true;
    } else {
      for (const p of panes) {
        if (p.claude?.state === 'needs_input' && prevState.get(p.id) !== 'needs_input') alert(p.id);
      }
    }
    prevState.clear();
    for (const p of panes) prevState.set(p.id, p.claude?.state);
  };

  check();
  const offState = store.subscribeState(check);
  const offEvent = commands.onEvent((ev) => {
    if (ev.kind === 'needs_input') alert(ev.pane);
  });
  return () => {
    offState();
    offEvent();
  };
}
