import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, RefObject } from 'react';
import type { PaneId } from '@claudetrol/shared';
import { commands, useConn, usePanes } from '../data';
import { isFocusLost } from '../lib/focus';
import { sortForDashboard, summarize } from '../lib/panes';
import { PaneCard, SkeletonCard, type ObserveFn } from './PaneCard';
import './Dashboard.css';

interface DashboardProps {
  /** Ids of the cards currently on (or near) screen; App subscribes them as `preview`. */
  onVisibleChange: (ids: PaneId[]) => void;
}

// Kept across mounts so coming back from a pane restores the list position.
let savedScrollTop = 0;

export const Dashboard = memo(function Dashboard({ onVisibleChange }: DashboardProps) {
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
  if (conn.status === 'unauthorized') summaryNode = <span>Signed out</span>;
  else if (conn.status === 'rate_limited') summaryNode = <span>Too many attempts</span>;
  else if (!hasHello) summaryNode = <span>Connecting…</span>;
  else if (!summary.total) summaryNode = <span>No panes</span>;
  else {
    summaryNode = (
      <>
        {summary.needs > 0 && <span className="dash-sum-needs">{summary.needs} need{summary.needs === 1 ? 's' : ''} input</span>}
        {summary.working > 0 && <span className="dash-sum-working">{summary.working} working</span>}
        <span>
          {summary.total} pane{summary.total === 1 ? '' : 's'}
        </span>
      </>
    );
  }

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
        <h1 className="dash-title">
          <span className="dash-mark" aria-hidden>
            ✳
          </span>
          Claudetrol
        </h1>
        <p className="dash-summary">
          {summaryNode}
        </p>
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
});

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
