// Hash navigation. Opening a pane from the dashboard pushes a history entry, so the phone's back
// gesture returns to the dashboard; switching between panes replaces it, so back never walks
// through every pane you swiped past. Fragment-only URLs keep `?mock=1` in location.search.
import { useMemo, useSyncExternalStore } from 'react';
import type { PaneId } from '@claudetrol/shared';
import { paneHref } from '../contracts';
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
  pushedFromDashboard = parseRoute(window.location.hash).view === 'dashboard';
  window.location.hash = paneHref(id);
}

/** Pane → pane: swipe, tab or tile tap (replace). */
export function switchPane(id: PaneId): void {
  const href = paneHref(id);
  if (window.location.hash !== href) window.location.replace(href);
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
