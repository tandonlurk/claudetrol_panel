import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { TouchEvent as ReactTouchEvent } from 'react';
import { MAX_HISTORY_LINES, type PaneId } from '@claudetrol/shared';
import type { PaneHistory } from '../contracts';
import { commands, useHistory, useScreen } from '../data';
import { trimHistoryOverlap } from '../lib/panes';
import { TerminalView } from './TerminalView';
import { followTouch } from './touch';
import './PaneTerminal.css';

/** Within this many px of the bottom counts as "at the bottom" (keep following). */
const PIN_SLACK = 24;
/** Drag distance at scrollTop 0 that asks for history. */
const PULL_THRESHOLD = 64;
const FIRST_HISTORY_LINES = 2000;

// History lines trimmed against the live screen as it was when the history arrived. Cached per
// history array so 5 Hz live updates never re-trim (or re-render) thousands of history rows.
const trimmedCache = new WeakMap<readonly string[], string[]>();
function trimmedHistory(history: readonly string[], live: readonly string[], rows: number): string[] {
  let t = trimmedCache.get(history);
  if (!t) {
    t = trimHistoryOverlap(history, live, rows);
    trimmedCache.set(history, t);
  }
  return t;
}

type PullState = 'idle' | 'pulling' | 'armed';

/** The last answer filled the request, so a bigger one may find more scrollback. */
function hasMoreHistory(h: PaneHistory): boolean {
  return h.requestedLines < MAX_HISTORY_LINES && h.lines.length >= h.requestedLines;
}

interface PaneTerminalProps {
  paneId: PaneId;
  /** pane.rows, used to trim the history overlap when the live screen can't be matched. */
  rows: number;
}

/**
 * A pane's live screen in its own scroller: follows the bottom while you're there, offers
 * "Jump to latest" once you scroll up, and loads scrollback above the live lines on pull-down.
 * Mount with `key={paneId}` so switching panes starts pinned to the bottom.
 */
export const PaneTerminal = memo(function PaneTerminal({ paneId, rows }: PaneTerminalProps) {
  const screen = useScreen(paneId);
  const history = useHistory(paneId);
  const lines = screen?.lines;

  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const liveRef = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const touching = useRef(false);
  /** A screen arrived while a finger was down; catch up on touchend. */
  const pendingFollow = useRef(false);
  const liveTop = useRef<number | null>(null);
  const hasNewRef = useRef(false);
  const pullRef = useRef<{ x: number; y: number; state: PullState } | null>(null);

  const [following, setFollowing] = useState(true);
  const [hasNew, setHasNewState] = useState(false);
  const [pull, setPull] = useState<PullState>('idle');

  const setHasNew = useCallback((v: boolean) => {
    if (hasNewRef.current !== v) {
      hasNewRef.current = v;
      setHasNewState(v);
    }
  }, []);

  const toBottom = useCallback(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  // New screen: follow it if pinned, otherwise flag it on the jump pill.
  useLayoutEffect(() => {
    if (!lines) return;
    if (!pinned.current) setHasNew(true);
    else if (touching.current) pendingFollow.current = true;
    else toBottom();
  }, [lines, toBottom, setHasNew]);

  // Anything inserted or removed above the live lines (history region, status bar) must not move
  // what the user is reading: shift scrollTop by the change in the live block's offset.
  useLayoutEffect(() => {
    const live = liveRef.current;
    const el = scrollRef.current;
    if (!live || !el) return;
    const top = live.offsetTop;
    const prev = liveTop.current;
    liveTop.current = top;
    if (prev === null || prev === top) return;
    if (pinned.current) toBottom();
    else el.scrollTop += top - prev;
  });

  // While pinned, stay at the bottom whenever sizes change, not only when a screen arrives:
  // the scroller shrinking (controls bar grows with a draft or an error line, keyboard opens,
  // rotation) or the content reflowing (font load, wrap width). Unpinned: leave the position alone.
  useEffect(() => {
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!el || !content || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      if (!pinned.current) return;
      const scrollerResized = entries.some((e) => e.target === el);
      // The viewport itself changed size: nothing the finger is doing depends on the old position.
      if (scrollerResized || !touching.current) toBottom();
      else pendingFollow.current = true;
    });
    ro.observe(el);
    ro.observe(content);
    return () => ro.disconnect();
  }, [toBottom]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= PIN_SLACK;
    if (atBottom !== pinned.current) {
      pinned.current = atBottom;
      setFollowing(atBottom);
    }
    if (atBottom) setHasNew(false);
  };

  const jumpToLatest = () => {
    pinned.current = true;
    setFollowing(true);
    setHasNew(false);
    toBottom();
  };

  const loadHistory = useCallback(() => {
    if (history?.status === 'loading') return;
    // First pull: 2000 lines; any later pull: 5000. A failed request is retried as it was.
    let n = FIRST_HISTORY_LINES;
    if (history?.status === 'failed') n = history.requestedLines || FIRST_HISTORY_LINES;
    else if (history && history.lines.length > 0) n = MAX_HISTORY_LINES;
    commands.requestHistory(paneId, n);
  }, [history, paneId]);

  const hideHistory = useCallback(() => commands.clearHistory(paneId), [paneId]);
  const loadHistoryRef = useRef(loadHistory);
  useEffect(() => {
    loadHistoryRef.current = loadHistory;
  }, [loadHistory]);

  // ---- pull-down at the top for history (manual touch tracking) ----

  const setPullOffset = (px: number, animate: boolean) => {
    const c = contentRef.current;
    if (!c) return;
    c.style.transition = animate ? 'transform 180ms ease-out' : '';
    c.style.transform = px ? `translate3d(0, ${px}px, 0)` : '';
  };

  const setPullState = (state: PullState) => {
    if (pullRef.current) pullRef.current.state = state;
    setPull(state);
  };

  // touchmove/touchend are followed on the start target (see touch.ts): a screen update can
  // remove the touched line mid-gesture, and `touching` must never get stuck on.
  const onTouchStart = (e: ReactTouchEvent<HTMLDivElement>) => {
    touching.current = true;
    const el = scrollRef.current;
    const t = e.touches[0];
    pullRef.current =
      el && t && e.touches.length === 1 && el.scrollTop <= 0 && history?.status !== 'loading'
        ? { x: t.clientX, y: t.clientY, state: 'idle' }
        : null;
    followTouch(e.target, { move: onTouchMove, end: onTouchEnd });
  };

  const onTouchMove = (e: TouchEvent) => {
    const p = pullRef.current;
    const t = e.touches[0];
    if (!p || !t) return;
    const dy = t.clientY - p.y;
    const dx = t.clientX - p.x;
    if (dy <= 0 || Math.abs(dx) > dy) {
      if (p.state !== 'idle') setPullState('idle');
      setPullOffset(0, false);
      if (dy < -8 || Math.abs(dx) > 24) pullRef.current = null;
      return;
    }
    const el = scrollRef.current;
    // iOS rubber-bands the scroller itself (scrollTop < 0); elsewhere give our own feedback.
    setPullOffset(el && el.scrollTop < 0 ? 0 : Math.min(dy * 0.45, 90), false);
    const next: PullState = dy > PULL_THRESHOLD ? 'armed' : dy > 8 ? 'pulling' : 'idle';
    if (next !== p.state) setPullState(next);
  };

  const onTouchEnd = (e: TouchEvent, cancelled: boolean) => {
    touching.current = e.touches.length > 0;
    const p = pullRef.current;
    pullRef.current = null;
    if (p) {
      setPullOffset(0, true);
      if (p.state !== 'idle') setPull('idle');
      if (p.state === 'armed' && !cancelled) loadHistoryRef.current();
    }
    if (touching.current) return;
    if (pendingFollow.current && pinned.current) toBottom();
    pendingFollow.current = false;
  };

  // ---- render ----

  const historyLines =
    history && history.lines.length > 0 ? trimmedHistory(history.lines, lines ?? [], rows) : undefined;
  const status = history?.status;
  const more = !!history && !!historyLines && hasMoreHistory(history);

  let bar;
  if (status === 'loading') {
    bar = (
      <div className="pt-bar" role="status">
        <span className="pt-spinner" aria-hidden />
        Loading history…
      </div>
    );
  } else if (status === 'failed') {
    bar = (
      <div className="pt-bar is-error" role="alert">
        <span className="pt-bar-msg">Couldn’t load history{history?.error ? `: ${history.error}` : ''}</span>
        <button type="button" className="pt-bar-btn" onClick={loadHistory}>
          Retry
        </button>
        {historyLines && (
          <button type="button" className="pt-bar-btn" onClick={hideHistory}>
            Hide history
          </button>
        )}
      </div>
    );
  } else {
    const label =
      pull === 'armed'
        ? 'Release to load history'
        : !historyLines
          ? 'Pull for history'
          : more
            ? `Pull for more history (${MAX_HISTORY_LINES} lines)`
            : 'Pull to refresh history';
    bar = (
      <div className="pt-bar" data-pull={pull}>
        <button type="button" className="pt-bar-pull" onClick={loadHistory}>
          <span className="pt-arrow" aria-hidden>
            ↓
          </span>
          {label}
        </button>
        {historyLines && (
          <button type="button" className="pt-bar-btn" onClick={hideHistory}>
            Hide history
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="pt">
      <div
        className="pt-scroll"
        ref={scrollRef}
        onScroll={onScroll}
        onTouchStart={onTouchStart}
      >
        <div className="pt-content" ref={contentRef}>
          {bar}
          {historyLines && (
            <>
              {historyLines.length > 0 ? (
                <TerminalView lines={historyLines} className="pt-history" />
              ) : (
                <div className="pt-history-empty">No earlier history</div>
              )}
              <div className="pt-divider">
                <span>live screen</span>
              </div>
            </>
          )}
          <div ref={liveRef} className="pt-live">
            {lines ? <TerminalView lines={lines} /> : <TerminalSkeleton />}
          </div>
        </div>
      </div>
      {!following && (
        <button
          type="button"
          className="pt-jump"
          onClick={jumpToLatest}
          aria-label={hasNew ? 'Jump to latest (new output)' : 'Jump to latest'}
        >
          {hasNew && <i className="pt-jump-dot" aria-hidden />}
          Jump to latest ↓
        </button>
      )}
    </div>
  );
});

function TerminalSkeleton() {
  return (
    <div className="pt-skeleton" aria-label="Waiting for the screen">
      <i style={{ width: '62%' }} />
      <i style={{ width: '85%' }} />
      <i style={{ width: '40%' }} />
      <i style={{ width: '74%' }} />
      <i style={{ width: '55%' }} />
    </div>
  );
}
