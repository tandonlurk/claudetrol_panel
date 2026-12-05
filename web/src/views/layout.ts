// Responsive tile layout for the focus view.
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type { PaneId, PaneInfo } from '@claudetrol/shared';
import { pickTiles, sameIds } from '../lib/panes';

const Q_FOUR = '(min-width: 1000px) and (min-height: 600px)';
const Q_TWO = '(orientation: landscape), (min-width: 700px)';

let queries: { four: MediaQueryList; two: MediaQueryList } | undefined;
function mq() {
  queries ??= { four: window.matchMedia(Q_FOUR), two: window.matchMedia(Q_TWO) };
  return queries;
}

function subscribe(cb: () => void): () => void {
  const { four, two } = mq();
  four.addEventListener('change', cb);
  two.addEventListener('change', cb);
  return () => {
    four.removeEventListener('change', cb);
    two.removeEventListener('change', cb);
  };
}

function snapshot(): number {
  const { four, two } = mq();
  return four.matches ? 4 : two.matches ? 2 : 1;
}

/** How many live tiles fit: 1 (portrait phone), 2 (landscape phone, ≥700px), 4 (large screens). */
export function useTileCount(): number {
  return useSyncExternalStore(subscribe, snapshot);
}

/** Tile ids for the focus view; keeps the previous grid while the active pane is part of it. */
export function useTileIds(panes: readonly PaneInfo[], activeId: PaneId | undefined, count: number): PaneId[] {
  const prevRef = useRef<PaneId[]>([]);
  const ids = useMemo(() => {
    const next = pickTiles(panes, activeId, count, prevRef.current);
    return sameIds(next, prevRef.current) ? prevRef.current : next;
  }, [panes, activeId, count]);
  useEffect(() => {
    prevRef.current = ids;
  }, [ids]);
  return ids;
}
