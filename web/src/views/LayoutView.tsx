// Layout view (Round 3): the tmux window's pane arrangement as colored squares. Tap a square to open
// its terminal; in edit mode a tap opens a small editor for the square's symbol and border style.
// The frame (header and stage) is turned 90° on a portrait phone, so it reads upright sideways.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, JSX } from 'react';
import type { PaneInfo } from '@claudetrol/shared';
import { useConn, usePanes } from '../data';
import {
  BORDER_STYLES, graphemes, sanitizeSymbol, usePaneDecor, useLayoutWindow, type PaneDecor,
} from '../lib/decor';
import { fitStage, groupWindows, pickWindow, urgentTone, windowGeometry, type PaneRect } from '../lib/layoutMap';
import { isFocusLost } from '../lib/focus';
import { displayTitle, paneStatus, summarize } from '../lib/panes';
import { StatusCounts } from './StatusCounts';
import { openPane } from './nav';
import './LayoutView.css';

export interface LayoutViewProps {
  /** Switch the dashboard back to the card list. */
  onShowCards: () => void;
}

const QUICK_SYMBOLS = ['★', '◆', '●', '▲', '■', '✳', '⚡', '✓', '✗', '🔥', '🧪', '🚀', '🛠', '🐛'];

type SquareTone = 'working' | 'needs' | 'error' | 'neutral';

function useSize(ref: React.RefObject<HTMLElement | null>): { w: number; h: number } {
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      setSize((s) => (s.w === w && s.h === h ? s : { w, h }));
    };
    update();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', update);
      return () => window.removeEventListener('resize', update);
    }
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return size;
}

export function LayoutView({ onShowCards }: LayoutViewProps): JSX.Element {
  const panes = usePanes();
  const conn = useConn();
  const [decors, setDecor] = usePaneDecor();
  const [savedWindow, setSavedWindow] = useLayoutWindow();
  const [editing, setEditing] = useState(false);
  const [selected, setSelected] = useState<string>();
  const lastSquare = useRef<HTMLElement | null>(null);
  const areaRef = useRef<HTMLDivElement>(null);
  const area = useSize(areaRef);

  const groups = useMemo(() => groupWindows(panes), [panes]);
  const current = pickWindow(groups, savedWindow);
  const geometry = useMemo(() => windowGeometry(current?.panes ?? []), [current]);
  const summary = useMemo(() => summarize(panes), [panes]);
  const { rotate } = fitStage(area.w, area.h, geometry.aspect);

  const selPane = selected ? current?.panes.find((p) => p.target === selected) : undefined;

  const pick = useCallback((pane: PaneInfo, el: HTMLElement) => {
    if (editing) {
      lastSquare.current = el;
      setSelected(pane.target);
    } else openPane(pane.id);
  }, [editing]);

  const closeEditor = useCallback(() => setSelected(undefined), []);
  const toggleEdit = () => {
    setEditing((e) => !e);
    setSelected(undefined);
  };
  const chooseWindow = (key: string) => {
    setSavedWindow(key);
    setSelected(undefined);
  };

  useEffect(() => {
    if (!editing) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (selected) setSelected(undefined);
      else setEditing(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editing, selected]);

  // The editor's buttons went away: hand focus back to the square it was editing.
  const hadEditor = useRef(false);
  useEffect(() => {
    if (hadEditor.current && !selPane && isFocusLost()) lastSquare.current?.focus();
    hadEditor.current = !!selPane;
  }, [selPane]);

  const hasHello = conn.status === 'open' || panes.length > 0;
  let message: string | undefined;
  if (conn.status === 'unauthorized') message = 'Signed out';
  else if (conn.status === 'rate_limited') message = 'Too many attempts';
  else if (!hasHello) message = 'Connecting…';
  else if (!current) message = 'No panes';

  const frameStyle: CSSProperties = rotate
    ? { width: area.h, height: area.w, transform: 'translate(-50%, -50%) rotate(90deg)' }
    : {};

  return (
    <div className="lv" ref={areaRef} data-edit={editing || undefined}>
      <div className="lv-frame" data-rot={rotate || undefined} style={frameStyle}>
        <header className="lv-head">
          <StatusCounts summary={summary} />
          {groups.length > 1 && (
            <div className="lv-pills" role="group" aria-label="Window">
              {groups.map((g) => {
                const tone = urgentTone(g.panes);
                return (
                  <button
                    key={g.key}
                    type="button"
                    className="lv-btn lv-pill"
                    aria-pressed={g.key === current?.key}
                    onClick={() => chooseWindow(g.key)}
                  >
                    {tone && <span className="lv-dot" data-tone={tone} aria-hidden />}
                    {g.key}
                  </button>
                );
              })}
            </div>
          )}
          <div className="lv-actions">
            {current && (
              <button type="button" className="lv-btn" aria-pressed={editing} onClick={toggleEdit}>
                Edit
              </button>
            )}
            <button type="button" className="lv-btn" onClick={onShowCards}>
              Cards
            </button>
          </div>
        </header>
        {message ? (
          <p className="lv-msg">{message}</p>
        ) : (
          <>
            <div className="lv-stage">
              <div className="lv-board" style={{ '--aspect': geometry.aspect } as CSSProperties}>
                {geometry.rects.map((r) => (
                  <Square
                    key={r.pane.id}
                    rect={r}
                    decor={decors[r.pane.target]}
                    editing={editing}
                    selected={editing && r.pane.target === selected}
                    onPick={pick}
                  />
                ))}
              </div>
              {editing && !selPane && <p className="lv-hint">Tap a square to give it a symbol or border</p>}
            </div>
            {selPane && (
              <Editor
                pane={selPane}
                decor={decors[selPane.target]}
                onChange={(d) => setDecor(selPane.target, d)}
                onDone={closeEditor}
              />
            )}
          </>
        )}
      </div>
    </div>
  );
}

interface SquareProps {
  rect: PaneRect;
  decor: PaneDecor | undefined;
  editing: boolean;
  selected: boolean;
  onPick: (pane: PaneInfo, el: HTMLElement) => void;
}

const GAP_PX = 3;

const Square = memo(function Square({ rect, decor, editing, selected, onPick }: SquareProps) {
  const { pane, x, y, w, h } = rect;
  const status = paneStatus(pane);
  const tone: SquareTone = status.tone === 'working' || status.tone === 'needs' || status.tone === 'error' ? status.tone : 'neutral';
  const symbol = decor?.symbol;
  const style = {
    left: `calc(${x * 100}% + ${GAP_PX}px)`,
    top: `calc(${y * 100}% + ${GAP_PX}px)`,
    width: `calc(${w * 100}% - ${GAP_PX * 2}px)`,
    height: `calc(${h * 100}% - ${GAP_PX * 2}px)`,
  };
  const label = `${displayTitle(pane)}, ${status.label}`;
  return (
    <button
      type="button"
      className="lv-sq"
      style={style}
      data-tone={tone}
      data-border={decor?.border}
      aria-label={editing ? `Edit ${label}` : label}
      aria-pressed={editing ? selected : undefined}
      onClick={(e) => onPick(pane, e.currentTarget)}
    >
      {symbol && (
        <span className="lv-sym" data-len={Math.min(3, graphemes(symbol).length)} aria-hidden>
          {symbol}
        </span>
      )}
      <span className="lv-idx" aria-hidden>.{pane.index}</span>
    </button>
  );
});

interface EditorProps {
  pane: PaneInfo;
  decor: PaneDecor | undefined;
  onChange: (decor: PaneDecor | undefined) => void;
  onDone: () => void;
}

function Editor({ pane, decor, onChange, onDone }: EditorProps) {
  const symbol = decor?.symbol ?? '';
  const border = decor?.border;
  return (
    <section className="lv-editor" aria-label={`Edit pane ${pane.target}`}>
      <div className="lv-ed-row">
        <label className="lv-ed-target">
          <span className="lv-ed-name">{pane.target}</span>
          <input
            className="lv-ed-input"
            type="text"
            inputMode="text"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder="Symbol"
            aria-label="Symbol"
            value={symbol}
            onChange={(e) => onChange({ ...decor, symbol: sanitizeSymbol(e.target.value) })}
          />
        </label>
        <div className="lv-ed-borders" role="group" aria-label="Border style">
          {BORDER_STYLES.map((b) => (
            <button
              key={b}
              type="button"
              className="lv-ed-border"
              data-border={b}
              aria-label={b}
              aria-pressed={(border ?? 'solid') === b}
              onClick={() => onChange({ ...decor, border: b === 'solid' ? undefined : b })}
            >
              <span aria-hidden />
            </button>
          ))}
        </div>
        <button type="button" className="lv-btn" disabled={!decor} onClick={() => onChange(undefined)}>
          Clear
        </button>
        <button type="button" className="lv-btn lv-btn--primary" onClick={onDone}>
          Done
        </button>
      </div>
      <div className="lv-ed-picks" role="group" aria-label="Quick symbols">
        {QUICK_SYMBOLS.map((s) => (
          <button
            key={s}
            type="button"
            className="lv-ed-pick"
            aria-label={`Symbol ${s}`}
            aria-pressed={symbol === s}
            onClick={() => onChange({ ...decor, symbol: symbol === s ? undefined : s })}
          >
            {s}
          </button>
        ))}
      </div>
    </section>
  );
}
