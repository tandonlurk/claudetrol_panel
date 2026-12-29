// Layout view (Round 3): the tmux window's pane arrangement as colored squares. Tap a square to open
// its terminal; in edit mode a tap opens a small editor for the square's symbol and border style.
// Party mode (views/party) turns the squares into loud meme art with horns.
// The frame (header and stage) is turned 90° on a portrait phone, so it reads upright sideways.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, JSX, MouseEvent, ReactNode } from 'react';
import type { PaneId, PaneInfo } from '@claudetrol/shared';
import { useConn, useHosts, usePanes } from '../data';
import { multiHost } from '../lib/hosts';
import {
  BORDER_STYLES, decorFor, graphemes, sanitizeSymbol, usePaneDecor, useLayoutWindow, type PaneDecor,
} from '../lib/decor';
import { AGENT_ICONS, AGENT_ICON_LABELS, resolveIcon } from '../lib/icon';
import { fitStage, groupWindows, keepSix, pickWindow, urgentTone, windowGeometry, type PaneRect, type Spare } from '../lib/layoutMap';
import { isFocusLost } from '../lib/focus';
import { displayTitle, paneStatus, shortPath, summarize } from '../lib/panes';
import { useMemes, type Memes } from '../lib/memes';
import { asStation, playRadio, stopRadio, useRadio } from '../lib/radio';
import { fileName, slotOf, usePartyStyle, type PartyStyle } from '../lib/style';
import { paneMood, type Mood } from '../lib/party';
import { ackAllReady, ackReady, useReadyPanes } from '../lib/ready';
import { armSound, setMuted, useSound } from '../lib/sound';
import { Hero } from './party/art';
import { IconArt } from './party/IconArt';
import { PartyArt } from './party/PartyArt';
import { StylePanel } from './party/StylePanel';
import { useFadingHeader, useHorns, usePartyToggle, useWakeLock } from './party/useParty';
import { DevicesButton } from './devices/DevicesButton';
import { NoPanes } from './devices/NoPanes';
import { FilesButton } from './files/FilesButton';
import { StatusCounts } from './StatusCounts';
import { useMultiTile } from './layout';
import { openPane } from './nav';
import './LayoutView.css';

export interface LayoutViewProps {
  /** Switch the dashboard back to the card list. */
  onShowCards: () => void;
}

// Borders drawn by an overlay (.lv-fx) instead of the CSS border.
const FANCY: ReadonlySet<string> = new Set(['neon', 'rainbow', 'ants', 'hazard', 'gold', 'pixel']);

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

  const hosts = useHosts();
  const groups = useMemo(() => groupWindows(panes, multiHost(hosts) ? hosts.find((h) => h.local)?.name : undefined), [panes, hosts]);
  const current = pickWindow(groups, savedWindow);
  const geometry = useMemo(() => keepSix(windowGeometry(current?.panes ?? [])), [current]);
  const summary = useMemo(() => summarize(panes), [panes]);
  const { rotate } = fitStage(area.w, area.h, geometry.aspect);

  const [party, toggleParty] = usePartyToggle();
  const ready = useReadyPanes();
  const sound = useSound();
  const memes = useMemes();
  const style = usePartyStyle();
  const radio = useRadio();
  const [styling, setStyling] = useState(false);
  const [menu, setMenu] = useState(false);
  const [multiTile, toggleMultiTile] = useMultiTile();
  const showStyle = party && styling;
  // The radio belongs to the party view: leaving it, or switching party off, turns it off.
  useEffect(() => {
    if (!party) stopRadio();
    return stopRadio;
  }, [party]);
  // Every pane, not only this window's: an agent that finishes elsewhere should honk too.
  const moods = useMemo(
    () => new Map<PaneId, Mood>(panes.map((p) => [p.id, paneMood(p, ready.has(p.id))])),
    [panes, ready],
  );
  useHorns(moods, party, memes.sounds);
  useWakeLock(party);
  const pinned = !sound.armed || conn.status !== 'open' || editing || styling || menu;
  const header = useFadingHeader(party, pinned);

  const selPane = selected ? current?.panes.find((p) => p.id === selected) : undefined;

  const pick = useCallback((pane: PaneInfo, el: HTMLElement) => {
    if (editing) {
      lastSquare.current = el;
      setSelected(pane.id);
    } else {
      ackReady(pane.id);
      openPane(pane.id);
    }
  }, [editing]);

  // A tap that isn't on a square or a control: bring the header back and calm the finished ones.
  const onBackground = (e: MouseEvent) => {
    const el = e.target as Element;
    if (menu && !el.closest('.lv-menu, .lv-gear')) setMenu(false);
    if (!party) return;
    header.poke();
    if (!el.closest('button, input, select, label, .lv-head, .lv-editor')) ackAllReady();
  };

  const closeEditor = useCallback(() => setSelected(undefined), []);
  const toggleStyle = () => {
    setStyling((v) => !v);
    setEditing(false);
    setSelected(undefined);
  };
  const toggleEdit = () => {
    setStyling(false);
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
  let message: ReactNode;
  if (conn.status === 'unauthorized') message = 'Signed out';
  else if (conn.status === 'rate_limited') message = 'Too many attempts';
  else if (!hasHello) message = 'Connecting…';
  else if (!current) message = <NoPanes />;

  const frameStyle: CSSProperties = rotate
    ? { width: area.h, height: area.w, transform: 'translate(-50%, -50%) rotate(90deg)' }
    : {};

  return (
    <div className="lv" ref={areaRef} data-edit={editing || undefined} data-party={party || undefined} onClick={onBackground}>
      <div className="lv-frame" data-rot={rotate || undefined} style={frameStyle}>
        <header className="lv-head" data-hidden={header.hidden || undefined} onPointerDown={header.poke}>
          <StatusCounts summary={summary} all />
          {groups.length > 1 && (
            <div className="lv-pills" role="group" aria-label="Window">
              {groups.map((g) => {
                const tone = urgentTone(g.panes) ?? (party && g.panes.some((p) => moods.get(p.id) === 'ready') ? 'ready' : undefined);
                return (
                  <button
                    key={g.key}
                    type="button"
                    className="lv-btn lv-pill"
                    aria-pressed={g.key === current?.key}
                    onClick={() => chooseWindow(g.key)}
                  >
                    {tone && <span className="lv-dot" data-tone={tone} aria-hidden />}
                    {g.label}
                  </button>
                );
              })}
            </div>
          )}
          <div className="lv-actions">
            <DevicesButton className="lv-btn lv-gear" />
            <FilesButton className="lv-btn lv-gear" />
            <button
              type="button"
              className="lv-btn lv-gear"
              aria-label="Settings"
              aria-expanded={menu}
              aria-pressed={menu}
              onClick={() => setMenu((v) => !v)}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden focusable="false">
                <path
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4zM19.4 13.5a7.7 7.7 0 0 0 0-3l2-1.5-2-3.5-2.3.9a7.6 7.6 0 0 0-2.6-1.5L14 2.5h-4l-.5 2.4a7.6 7.6 0 0 0-2.6 1.5l-2.3-.9-2 3.5 2 1.5a7.7 7.7 0 0 0 0 3l-2 1.5 2 3.5 2.3-.9a7.6 7.6 0 0 0 2.6 1.5l.5 2.4h4l.5-2.4a7.6 7.6 0 0 0 2.6-1.5l2.3.9 2-3.5z"
                />
              </svg>
            </button>
          </div>
          {menu && (
            <div className="lv-menu" role="group" aria-label="Settings">
              <button type="button" className="lv-btn" aria-pressed={party} onClick={toggleParty}>
                Party
              </button>
              {party && !sound.armed && (
                <button type="button" className="lv-btn lv-btn--primary" onClick={() => armSound()}>
                  Arm horns
                </button>
              )}
              {party && sound.armed && (
                <button type="button" className="lv-btn" aria-pressed={sound.muted} onClick={() => setMuted(!sound.muted)}>
                  {sound.muted ? 'Unmute' : 'Mute'}
                </button>
              )}
              {party && (
                <button
                  type="button"
                  className="lv-btn"
                  aria-pressed={!!radio}
                  onClick={() => (radio ? stopRadio() : playRadio(asStation(style.station, memes.radio.length > 0), memes.radio))}
                >
                  Radio
                </button>
              )}
              {party && (
                <button type="button" className="lv-btn" aria-pressed={styling} onClick={() => { setMenu(false); toggleStyle(); }}>
                  Style
                </button>
              )}
              {current && (
                <button type="button" className="lv-btn" aria-pressed={editing} onClick={() => { setMenu(false); toggleEdit(); }}>
                  Edit
                </button>
              )}
              <button type="button" className="lv-btn" aria-pressed={multiTile} onClick={toggleMultiTile}>
                Side-by-side panes
              </button>
              <button type="button" className="lv-btn" onClick={onShowCards}>
                Cards
              </button>
            </div>
          )}
        </header>
        {message ? (
          <div className="lv-msg">{message}</div>
        ) : (
          <>
            <div className="lv-stage">
              <div className="lv-board" style={{ '--aspect': geometry.aspect } as CSSProperties}>
                {geometry.rects.map((r) => (
                  <Square
                    key={r.pane.id}
                    rect={r}
                    decor={decorFor(decors, r.pane)}
                    editing={editing}
                    selected={editing && r.pane.id === selected}
                    onPick={pick}
                    mood={party ? moods.get(r.pane.id) : undefined}
                    images={memes.images}
                    stickers={memes.stickers}
                    partyStyle={style}
                  />
                ))}
                {geometry.spare && <SpareCell cell={geometry.spare} />}
              </div>
              {editing && !selPane && <p className="lv-hint">Tap a square to give it an icon, sticker or border</p>}
            </div>
            {showStyle && <StylePanel memes={memes} onDone={toggleStyle} />}
            {selPane && (
              <Editor
                pane={selPane}
                decor={decorFor(decors, selPane)}
                memes={memes}
                onChange={(d) => setDecor(selPane, d)}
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
  /** Set only in party mode. */
  mood: Mood | undefined;
  images: readonly string[];
  stickers: readonly string[];
  partyStyle: PartyStyle;
}

const GAP_PX = 3;

function cellStyle({ x, y, w, h }: Spare): CSSProperties {
  return {
    left: `calc(${x * 100}% + ${GAP_PX}px)`,
    top: `calc(${y * 100}% + ${GAP_PX}px)`,
    width: `calc(${w * 100}% - ${GAP_PX * 2}px)`,
    height: `calc(${h * 100}% - ${GAP_PX * 2}px)`,
  };
}

/** The empty sixth cell of a five-pane window: Clawd bobbing along. */
const SpareCell = memo(function SpareCell({ cell }: { cell: Spare }) {
  return (
    <span className="lv-spare" style={cellStyle(cell)} aria-hidden>
      <span className="lv-spare-bob">
        <Hero id="clawd" sad={false} />
      </span>
    </span>
  );
});

const Square = memo(function Square({ rect, decor, editing, selected, onPick, mood, images, stickers, partyStyle }: SquareProps) {
  const { pane } = rect;
  const status = paneStatus(pane);
  const tone: SquareTone = status.tone === 'working' || status.tone === 'needs' || status.tone === 'error' ? status.tone : 'neutral';
  const symbol = decor?.symbol;
  const icon = resolveIcon(decor?.icon, images, stickers);
  const slot = slotOf(pane);
  // The pane's own border wins over its agent's.
  const border = decor?.border ?? partyStyle.borders[slot];
  const style = cellStyle(rect);
  const title = displayTitle(pane);
  const label = `${title}, ${status.label}${mood === 'ready' ? ', finished' : ''}`;
  return (
    <button
      type="button"
      className="lv-sq"
      style={style}
      data-tone={tone}
      data-border={border}
      data-mood={mood}
      aria-label={editing ? `Edit ${label}` : label}
      aria-pressed={editing ? selected : undefined}
      onClick={(e) => onPick(pane, e.currentTarget)}
    >
      {mood && (
        <PartyArt
          id={pane.id}
          mood={mood}
          slot={slot}
          choice={partyStyle.sprites[slot]}
          images={images}
          stickers={stickers}
          path={shortPath(pane.cwd)}
        />
      )}
      {border && FANCY.has(border) && <span className="lv-fx" data-fx={border} aria-hidden />}
      {icon && (
        <span className="lv-icon" aria-hidden>
          <IconArt art={icon} />
        </span>
      )}
      {!icon && symbol && (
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
  memes: Memes;
  onChange: (decor: PaneDecor | undefined) => void;
  onDone: () => void;
}

function Editor({ pane, decor, memes, onChange, onDone }: EditorProps) {
  const symbol = decor?.symbol ?? '';
  const border = decor?.border;
  const icon = decor?.icon;
  // An icon replaces the symbol and the other way round, so a square never shows both.
  const pickIcon = (next: string) => onChange({ ...decor, icon: icon === next ? undefined : next, symbol: undefined });
  const choices = [
    ...AGENT_ICONS.map((id) => ({ id: id as string, label: AGENT_ICON_LABELS[id] })),
    ...memes.stickers.map((url) => ({ id: `sticker:${fileName(url)}`, label: fileName(url) })),
  ];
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
            onChange={(e) => onChange({ ...decor, symbol: sanitizeSymbol(e.target.value), icon: undefined })}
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
              aria-pressed={border === b}
              onClick={() => onChange({ ...decor, border: border === b ? undefined : b })}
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
      <div className="lv-ed-picks" role="group" aria-label="Icons and stickers">
        {choices.map((c) => {
          const art = resolveIcon(c.id, memes.images, memes.stickers);
          return (
            <button
              key={c.id}
              type="button"
              className="lv-ed-pick"
              aria-label={`Icon ${c.label}`}
              aria-pressed={icon === c.id}
              onClick={() => pickIcon(c.id)}
            >
              {art && <IconArt art={art} />}
            </button>
          );
        })}
        {!memes.stickers.length && (
          <span className="lv-ed-note">Stickers: drop images named sticker-… in memes/</span>
        )}
      </div>
    </section>
  );
}
