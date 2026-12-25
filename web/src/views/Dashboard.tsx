import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, RefObject } from 'react';
import type { PaneId } from '@claudetrol/shared';
import { commands, useConn, usePanes } from '../data';
import { isFocusLost } from '../lib/focus';
import { sortForDashboard, summarize } from '../lib/panes';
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
        <p className="dash-empty-title">No tmux panes found</p>
        <p>Start a tmux session on your Mac. Panes show up here on their own.</p>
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
        {hasHello && !halted && <DashFooter serverVersion={conn.serverVersion} />}
      </div>
    </div>
  );
}

/** Server version and Sign out (P3: POST /api/logout). Two steps, so a stray tap can't sign the phone out. */
function DashFooter({ serverVersion }: { serverVersion: string | undefined }) {
  const [step, setStep] = useState<'idle' | 'confirm' | 'pending'>('idle');
  const [error, setError] = useState<string>();
  const live = useRef(true);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const signOutRef = useRef<HTMLButtonElement>(null);
  const prevStep = useRef(step);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    const prev = prevStep.current;
    prevStep.current = step;
    if (step === 'confirm') cancelRef.current?.focus();
    // Back from the confirm (Cancel, Escape, a failed sign-out): the focused button went with it (F23).
    else if (step === 'idle' && prev !== 'idle' && isFocusLost()) signOutRef.current?.focus();
  }, [step]);

  const signOut = async () => {
    if (step === 'pending') return;
    setStep('pending');
    setError(undefined);
    const res = await commands.signOut();
    // On success the store is now 'unauthorized' and this footer unmounts.
    if (!res.ok && live.current) {
      setStep('idle');
      setError(res.error);
    }
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && step === 'confirm') setStep('idle');
  };

  return (
    <footer className="dash-foot" onKeyDown={onKeyDown}>
      {step === 'idle' ? (
        <button type="button" className="dash-foot-btn" ref={signOutRef} onClick={() => setStep('confirm')}>
          Sign out
        </button>
      ) : (
        <div className="dash-foot-confirm" role="group" aria-label="Sign out">
          <p className="dash-foot-q">Sign out of this phone? Getting back in takes a new QR code from your Mac.</p>
          <div className="dash-foot-row">
            {/* aria-disabled, not disabled, while pending: a disabled button drops focus to the page. */}
            <button
              type="button"
              className="dash-foot-btn"
              ref={cancelRef}
              aria-disabled={step === 'pending' || undefined}
              onClick={() => { if (step !== 'pending') setStep('idle'); }}
            >
              Cancel
            </button>
            <button
              type="button"
              className="dash-foot-btn dash-foot-btn--danger"
              aria-disabled={step === 'pending' || undefined}
              onClick={() => void signOut()}
            >
              {step === 'pending' ? 'Signing out…' : 'Yes, sign out'}
            </button>
          </div>
        </div>
      )}
      {error && <p className="dash-foot-err" role="alert">Couldn’t sign out: {error}</p>}
      {serverVersion && <p className="dash-foot-ver">Claudetrol {serverVersion}</p>}
    </footer>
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
