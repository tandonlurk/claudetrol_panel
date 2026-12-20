import { memo, useEffect, useRef, useState } from 'react';
import type { ReactNode, TouchEvent as ReactTouchEvent } from 'react';
import type { PaneId, PaneInfo } from '@claudetrol/shared';
import { PaneControls } from '../controls';
import { useConn, useHosts, usePanes } from '../data';
import { paneTarget } from '../lib/hosts';
import { decorFor, usePaneDecor } from '../lib/decor';
import { displayTitle, needsInput } from '../lib/panes';
import { ModeChip, StatusDot, StatusPill } from './PaneBadges';
import { PaneTerminal } from './PaneTerminal';
import { goToDashboard, switchPane } from './nav';
import { followTouch } from './touch';
import './FocusView.css';

interface FocusViewProps {
  /** Pane from the route; may no longer exist. */
  activeId: PaneId;
  /** Panes shown as live tiles (1 on a portrait phone). Empty when the active pane is gone. */
  tileIds: PaneId[];
}

export function FocusView({ activeId, tileIds }: FocusViewProps) {
  const panes = usePanes();
  const conn = useConn();
  const active = panes.find((p) => p.id === activeId);
  // Signed out or rate-limited (P3): the connection banner's card says what to do.
  const halted = conn.status === 'unauthorized' || conn.status === 'rate_limited';

  let body: ReactNode;
  if (!active) {
    body = halted ? null
      : !panes.length && conn.status !== 'open' ? (
        <div className="focus-empty" role="status">
          <span className="focus-spinner" aria-hidden />
          <p>Connecting…</p>
        </div>
      ) : (
        <div className="focus-empty">
          <p className="focus-empty-title">Pane closed</p>
          <p>This tmux pane doesn’t exist anymore.</p>
          <button type="button" className="focus-empty-btn" onClick={goToDashboard}>
            Back to panes
          </button>
        </div>
      );
  } else if (tileIds.length > 1) {
    body = <TileGrid panes={panes} tileIds={tileIds} activeId={activeId} />;
  } else {
    body = (
      <SwipeArea panes={panes} activeId={activeId}>
        <PaneTerminal key={activeId} paneId={activeId} rows={active.rows} />
      </SwipeArea>
    );
  }

  return (
    <div className="focus">
      <div className="focus-top">
        <button type="button" className="focus-back" onClick={goToDashboard} aria-label="Back to all panes">
          <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden>
            <path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <TabStrip panes={panes} activeId={activeId} tileIds={tileIds} />
        <PaneArrows panes={panes} activeId={activeId} />
      </div>
      <div className="focus-body">{body}</div>
      {active && <PaneControls paneId={activeId} />}
    </div>
  );
}

// ---------------- previous / next pane ----------------

/** Arrows that step through the panes in tab order, past the last one back to the first. */
function PaneArrows({ panes, activeId }: { panes: PaneInfo[]; activeId: PaneId }) {
  const idx = panes.findIndex((p) => p.id === activeId);
  if (panes.length < 2 || idx < 0) return null;
  const step = (d: number) => switchPane(panes[(idx + d + panes.length) % panes.length]!.id);
  return (
    <div className="focus-arrows" role="group" aria-label="Switch pane">
      <button type="button" className="focus-arrow" aria-label="Previous pane" onClick={() => step(-1)}>
        <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden>
          <path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      <span className="focus-count" aria-hidden>{idx + 1}/{panes.length}</span>
      <button type="button" className="focus-arrow" aria-label="Next pane" onClick={() => step(1)}>
        <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden>
          <path d="M9 5l7 7-7 7" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
    </div>
  );
}

// ---------------- tab strip ----------------

function TabStrip({ panes, activeId, tileIds }: { panes: PaneInfo[]; activeId: PaneId; tileIds: PaneId[] }) {
  const ref = useRef<HTMLDivElement>(null);
  const first = useRef(true);
  const [decors] = usePaneDecor();

  // Keep the active tab in view (centered when possible).
  useEffect(() => {
    const strip = ref.current;
    const tab = strip?.querySelector<HTMLElement>('.tab[data-active="true"]');
    if (!strip || !tab) return;
    const left = Math.max(0, tab.offsetLeft - (strip.clientWidth - tab.offsetWidth) / 2);
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    strip.scrollTo({ left, behavior: first.current || reduce ? 'auto' : 'smooth' });
    first.current = false;
  }, [activeId, panes.length]);

  return (
    <div className="tabs" ref={ref} role="tablist" aria-label="Panes">
      {panes.map((p) => (
        <Tab
          key={p.id}
          pane={p}
          symbol={decorFor(decors, p)?.symbol}
          active={p.id === activeId}
          shown={tileIds.length > 1 && tileIds.includes(p.id)}
        />
      ))}
    </div>
  );
}

const Tab = memo(
  function Tab({ pane, symbol, active, shown }: { pane: PaneInfo; symbol?: string; active: boolean; shown: boolean }) {
    const hosts = useHosts();
    return (
      <button
        type="button"
        role="tab"
        aria-selected={active}
        className="tab"
        data-active={active}
        data-shown={shown}
        data-needs={needsInput(pane)}
        onClick={() => switchPane(pane.id)}
      >
        <span className="tab-chip">
          <StatusDot pane={pane} />
          {symbol && <span className="tab-sym">{symbol}</span>}
          <span className="tab-title">{displayTitle(pane)}</span>
          {/* Titles are the program's to set; the target says which pane this really is. */}
          {active && <span className="tab-target">{paneTarget(pane, hosts)}</span>}
        </span>
      </button>
    );
  },
  (a, b) =>
    a.active === b.active &&
    a.shown === b.shown &&
    a.symbol === b.symbol &&
    (a.pane === b.pane ||
      (a.pane.title === b.pane.title &&
        a.pane.target === b.pane.target &&
        a.pane.host === b.pane.host &&
        a.pane.cwd === b.pane.cwd &&
        a.pane.kind === b.pane.kind &&
        a.pane.command === b.pane.command &&
        a.pane.claude?.state === b.pane.claude?.state)),
);

// ---------------- single pane: swipe between panes ----------------

const SWIPE_MIN = 60;
const SWIPE_RATIO = 1.5;

/** True when the touch starts inside something that scrolls sideways (leave that gesture alone). */
function inHorizontalScroller(target: EventTarget | null, root: HTMLElement | null): boolean {
  for (let el = target instanceof Element ? target : null; el && el !== root; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 1) {
      const ox = getComputedStyle(el).overflowX;
      if (ox === 'auto' || ox === 'scroll') return true;
    }
  }
  return false;
}

function hasSelection(): boolean {
  const sel = window.getSelection?.();
  return !!sel && !sel.isCollapsed && sel.toString().length > 0;
}

function SwipeArea({ panes, activeId, children }: { panes: PaneInfo[]; activeId: PaneId; children: ReactNode }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const g = useRef<{ x: number; y: number; dx: number; dy: number; engaged: boolean } | null>(null);
  const [enter, setEnter] = useState<{ id: PaneId; from: 'left' | 'right' } | null>(null);

  const idx = panes.findIndex((p) => p.id === activeId);
  const prev = idx > 0 ? panes[idx - 1] : undefined;
  const next = idx >= 0 && idx < panes.length - 1 ? panes[idx + 1] : undefined;

  const shift = (px: number, animate: boolean) => {
    const el = innerRef.current;
    if (!el) return;
    el.style.transition = animate ? 'transform 200ms cubic-bezier(0.2, 0.8, 0.2, 1)' : '';
    el.style.transform = px ? `translate3d(${px}px, 0, 0)` : '';
  };

  // Moves and the end are followed on the start target (see touch.ts), since a screen update
  // can remove the touched line mid-swipe.
  const onTouchStart = (e: ReactTouchEvent<HTMLDivElement>) => {
    const t = e.touches[0];
    if (e.touches.length !== 1 || !t || hasSelection() || inHorizontalScroller(e.target, rootRef.current)) {
      if (g.current?.engaged) shift(0, true);
      g.current = null;
      return;
    }
    g.current = { x: t.clientX, y: t.clientY, dx: 0, dy: 0, engaged: false };
    followTouch(e.target, { move: onTouchMove, end: (_e, cancelled) => (cancelled ? onTouchCancel() : onTouchEnd()) });
  };

  const onTouchMove = (e: TouchEvent) => {
    const s = g.current;
    const t = e.touches[0];
    if (!s || !t) return;
    s.dx = t.clientX - s.x;
    s.dy = t.clientY - s.y;
    const ax = Math.abs(s.dx);
    const ay = Math.abs(s.dy);
    if (!s.engaged) {
      if (ay > 10 && ay >= ax) {
        g.current = null; // vertical scroll: not a swipe
        return;
      }
      if (ax > 10 && ax > SWIPE_RATIO * ay) s.engaged = true;
      else return;
    }
    const target = s.dx < 0 ? next : prev;
    const k = target ? 0.35 : 0.12; // resist at the ends
    shift(Math.max(-56, Math.min(56, s.dx * k)), false);
  };

  const onTouchEnd = () => {
    const s = g.current;
    g.current = null;
    if (!s?.engaged) return;
    shift(0, true);
    if (Math.abs(s.dx) >= SWIPE_MIN && Math.abs(s.dx) > SWIPE_RATIO * Math.abs(s.dy)) {
      const target = s.dx < 0 ? next : prev;
      if (target) {
        setEnter({ id: target.id, from: s.dx < 0 ? 'right' : 'left' });
        switchPane(target.id);
      }
    }
  };

  // The system took the gesture (e.g. the edge-swipe back): just settle.
  const onTouchCancel = () => {
    if (g.current?.engaged) shift(0, true);
    g.current = null;
  };

  // Reset any leftover offset when the pane changes.
  useEffect(() => shift(0, false), [activeId]);

  const enterClass = enter?.id === activeId ? ` swipe-in-${enter.from}` : '';

  return (
    <div
      className="swipe"
      ref={rootRef}
      onTouchStart={onTouchStart}
    >
      <div className="swipe-inner" ref={innerRef}>
        <div
          key={activeId}
          className={`swipe-page${enterClass}`}
          onAnimationEnd={(e) => {
            if (e.target === e.currentTarget) setEnter(null);
          }}
        >
          {children}
        </div>
      </div>
    </div>
  );
}

// ---------------- landscape / tablet: live tiles ----------------

function TileGrid({ panes, tileIds, activeId }: { panes: PaneInfo[]; tileIds: PaneId[]; activeId: PaneId }) {
  const byId = new Map(panes.map((p) => [p.id, p]));
  const [decors] = usePaneDecor();
  return (
    <div className="tiles" data-count={tileIds.length}>
      {tileIds.map((id) => {
        const p = byId.get(id);
        return p ? <Tile key={id} pane={p} symbol={decorFor(decors, p)?.symbol} active={id === activeId} /> : null;
      })}
    </div>
  );
}

const Tile = memo(
  function Tile({ pane, symbol, active }: { pane: PaneInfo; symbol?: string; active: boolean }) {
    const hosts = useHosts();
    return (
      <section
        className={active ? 'tile is-active' : 'tile'}
        data-needs={needsInput(pane)}
        aria-label={displayTitle(pane)}
        onClick={active ? undefined : () => switchPane(pane.id)}
      >
        <header className="tile-head">
          {symbol && <span className="tile-sym">{symbol}</span>}
          <span className="tile-title">{displayTitle(pane)}</span>
          <span className="tile-target">{paneTarget(pane, hosts)}</span>
          <span className="tile-badges">
            <ModeChip pane={pane} />
            <StatusPill pane={pane} />
          </span>
        </header>
        <PaneTerminal paneId={pane.id} rows={pane.rows} />
      </section>
    );
  },
  (a, b) =>
    a.active === b.active &&
    a.symbol === b.symbol &&
    (a.pane === b.pane ||
      (a.pane.id === b.pane.id &&
        a.pane.title === b.pane.title &&
        a.pane.target === b.pane.target &&
        a.pane.host === b.pane.host &&
        a.pane.cwd === b.pane.cwd &&
        a.pane.kind === b.pane.kind &&
        a.pane.command === b.pane.command &&
        a.pane.rows === b.pane.rows &&
        a.pane.claude?.state === b.pane.claude?.state &&
        a.pane.claude?.mode === b.pane.claude?.mode)),
);
