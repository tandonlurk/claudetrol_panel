// Hash navigation. Opening a pane from the dashboard pushes a history entry, so the phone's back
// gesture returns to the dashboard; switching between panes replaces it, so back never walks
// through every pane you swiped past. Fragment-only URLs keep `?mock=1` in location.search.
import { useMemo, useSyncExternalStore } from 'react';
import type { PaneId } from '@claudetrol/shared';
import { DEVICES_HREF, filesHref, paneHref } from '../contracts';
import { sendGuard } from '../controls/guards';
import { parseRoute, type Route } from '../lib/route';

/** True while the current pane entry was pushed on top of the dashboard entry. */
let pushedFromDashboard = false;
window.addEventListener('hashchange', () => {
  if (parseRoute(window.location.hash).view === 'dashboard') pushedFromDashboard = false;
});

function subscribeHash(cb: () => void): () => void {
  window.addEventListener('hashchange', cb);
  return () => window.removeEventListener('hashchange', cb);
}

const getHash = () => window.location.hash;

export function useRoute(): Route {
  const hash = useSyncExternalStore(subscribeHash, getHash);
  return useMemo(() => parseRoute(hash), [hash]);
}

/** Dashboard → pane (push). */
export function openPane(id: PaneId): void {
  // F32: the first tap of a double tap on a card or layout square opens the pane, and the second
  // lands on whatever the focus view put under the finger, often a quick key (1, ^C, Esc) that acts
  // on a single tap. Hold the pane's controls for SETTLE_MS, as after a send (F22).
  sendGuard.hold(id);
  pushedFromDashboard = parseRoute(window.location.hash).view === 'dashboard';
  window.location.hash = paneHref(id);
}

/** Pane → pane: swipe, tab or tile tap (replace). */
export function switchPane(id: PaneId): void {
  const href = paneHref(id);
  if (window.location.hash !== href) window.location.replace(href);
}

/** Dashboard → files, and one folder into another (push, so back retraces the folders). */
export function openFiles(host?: string, path = ''): void {
  if (parseRoute(window.location.hash).view === 'dashboard') pushedFromDashboard = false;
  window.location.hash = filesHref(host, path);
}

/** Dashboard → devices (push). */
export function openDevices(): void {
  if (parseRoute(window.location.hash).view === 'dashboard') pushedFromDashboard = false;
  window.location.hash = DEVICES_HREF;
}

/** Back button in the focus view. */
export function goToDashboard(): void {
  if (pushedFromDashboard) {
    pushedFromDashboard = false;
    window.history.back();
  } else {
    window.location.replace('#/');
  }
}
