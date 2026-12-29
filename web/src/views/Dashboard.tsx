import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import type { RefObject } from 'react';
import type { PaneId } from '@claudetrol/shared';
import { useConn, usePanes } from '../data';
import { sortForDashboard, summarize } from '../lib/panes';
import { DevicesButton } from './devices/DevicesButton';
import { NoPanes } from './devices/NoPanes';
import { FilesButton } from './files/FilesButton';
import { useDashView } from './dashView';
import { LayoutView } from './LayoutView';
import { PaneCard, SkeletonCard, type ObserveFn } from './PaneCard';
import { StatusCounts } from './StatusCounts';
import './Dashboard.css';

interface DashboardProps {
  /** Ids of the cards currently on (or near) screen; App subscribes them as `preview`. */
  onVisibleChange: (ids: PaneId[]) => void;
}

// Kept across mounts so coming back from a pane restores the list position.
let savedScrollTop = 0;

export const Dashboard = memo(function Dashboard({ onVisibleChange }: DashboardProps) {
  const [view, setView] = useDashView();
  // The layout view shows no cards: nothing is on screen, so no previews stay subscribed.
  useEffect(() => {
    if (view === 'layout') onVisibleChange([]);
  }, [view, onVisibleChange]);
  if (view === 'layout') return <LayoutView onShowCards={() => setView('cards')} />;
  return <CardsDashboard onVisibleChange={onVisibleChange} onShowLayout={() => setView('layout')} />;
});

function CardsDashboard({ onVisibleChange, onShowLayout }: DashboardProps & { onShowLayout: () => void }) {
  const panes = usePanes();
  const conn = useConn();
  const sorted = useMemo(() => sortForDashboard(panes), [panes]);
  const summary = useMemo(() => summarize(panes), [panes]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const observe = useVisibleIds(scrollRef, onVisibleChange);

  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = savedScrollTop;
  }, []);

  const hasHello = conn.status === 'open' || panes.length > 0;
  // Signed out or rate-limited (P3): the connection banner's card says what to do; nothing else shows.
  const halted = conn.status === 'unauthorized' || conn.status === 'rate_limited';
  let summaryNode;
  if (conn.status === 'unauthorized') summaryNode = <p className="dash-status">Signed out</p>;
  else if (conn.status === 'rate_limited') summaryNode = <p className="dash-status">Too many attempts</p>;
  else if (!hasHello) summaryNode = <p className="dash-status">Connecting…</p>;
  else if (!summary.total) summaryNode = <p className="dash-status">No panes</p>;
  else summaryNode = <StatusCounts summary={summary} />;

  let body;
  if (halted) {
    body = null;
  } else if (panes.length) {
    body = (
      <div className="dash-grid">
        {sorted.map((p) => (
          <PaneCard key={p.id} pane={p} observe={observe} />
        ))}
      </div>
    );
  } else if (conn.status === 'open') {
    body = (
      <div className="dash-empty">
        <NoPanes />
      </div>
    );
  } else {
    body = (
      <div className="dash-grid">
        <SkeletonCard />
        <SkeletonCard />
        <SkeletonCard />
      </div>
    );
  }

  return (
    <div className="dash">
      <header className="dash-head">
        {summaryNode}
        <DevicesButton className="dash-view-btn dash-files-btn" />
        <FilesButton className="dash-view-btn dash-files-btn" />
        <button type="button" className="dash-view-btn" aria-label="Show pane layout" title="Layout view" onClick={onShowLayout}>
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
            <rect x="3.5" y="3.5" width="7" height="17" rx="1.5" />
            <rect x="13.5" y="3.5" width="7" height="7" rx="1.5" />
            <rect x="13.5" y="13.5" width="7" height="7" rx="1.5" />
          </svg>
        </button>
      </header>
      <div
        className="dash-scroll"
        ref={scrollRef}
        onScroll={(e) => {
          savedScrollTop = e.currentTarget.scrollTop;
        }}
      >
        {body}
      </div>
    </div>
  );
}

/**
 * Tracks which cards intersect the scroller (plus a small margin) with one IntersectionObserver
 * and reports the visible ids, debounced, sorted for stable dedupe in the store.
 */
function useVisibleIds(rootRef: RefObject<HTMLElement | null>, onChange: (ids: PaneId[]) => void): ObserveFn {
  const cbRef = useRef(onChange);
  useEffect(() => {
    cbRef.current = onChange;
  });
  const s = useRef({
    io: undefined as IntersectionObserver | undefined,
    els: new Map<Element, PaneId>(),
    visible: new Set<PaneId>(),
    timer: 0,
    active: false,
  }).current;

  const schedule = useCallback(() => {
    window.clearTimeout(s.timer);
    s.timer = window.setTimeout(() => {
      if (s.active) cbRef.current([...s.visible].sort());
    }, 80);
  }, [s]);

  useEffect(() => {
    s.active = true;
    schedule();
    return () => {
      s.active = false;
      window.clearTimeout(s.timer);
      s.io?.disconnect();
      s.io = undefined;
    };
  }, [s, schedule]);

  // Card effects run before this component's, so the observer is created lazily on first use.
  return useCallback<ObserveFn>(
    (el, id) => {
      if (!s.io) {
        s.io = new IntersectionObserver(
          (entries) => {
            let changed = false;
            for (const e of entries) {
              const pid = s.els.get(e.target);
              if (pid === undefined) continue;
              if (e.isIntersecting) {
                if (!s.visible.has(pid)) {
                  s.visible.add(pid);
                  changed = true;
                }
              } else if (s.visible.delete(pid)) changed = true;
            }
            if (changed) schedule();
          },
          { root: rootRef.current, rootMargin: '120px 0px' },
        );
        // Re-observe cards registered before a StrictMode/remount reset.
        for (const known of s.els.keys()) s.io.observe(known);
      }
      s.els.set(el, id);
      s.io.observe(el);
      return () => {
        s.io?.unobserve(el);
        s.els.delete(el);
        if (s.visible.delete(id)) schedule();
      };
    },
    [s, schedule, rootRef],
  );
}
