// Pure geometry for the layout view: group panes into tmux windows, place them as fractions of
// the window, and fit the result to the phone (turned 90° when that fills the screen better).
import type { PaneInfo } from '@claudetrol/shared';
import { paneStatus, type StatusTone } from './panes';

export interface WindowGroup {
  /** "session:window", e.g. "0:1"; a peer's windows are "air|0:1" (P15), so two Macs' "0:1" stay apart. */
  key: string;
  /** What the window switcher shows: the key, with the Mac's name in front when `hostLabel` was given. */
  label: string;
  session: string;
  window: number;
  /** The peer the window is on; absent for this Mac's. */
  host?: string;
  panes: PaneInfo[];
}

/**
 * Windows in server order (the order their first pane appears), each with its panes in server order.
 * `localName` is this Mac's name; give it when several Macs are listed, so every label says which Mac.
 */
export function groupWindows(panes: readonly PaneInfo[], localName?: string): WindowGroup[] {
  const groups = new Map<string, WindowGroup>();
  for (const p of panes) {
    const win = `${p.session}:${p.window}`;
    const key = p.host ? `${p.host}|${win}` : win;
    let g = groups.get(key);
    const owner = p.host ?? localName;
    if (!g) {
      groups.set(key, (g = {
        key, label: owner ? `${owner} ${win}` : win, session: p.session, window: p.window,
        ...(p.host ? { host: p.host } : {}), panes: [],
      }));
    }
    g.panes.push(p);
  }
  return [...groups.values()];
}

/** The saved window if it still exists, otherwise the first. */
export function pickWindow(groups: readonly WindowGroup[], saved: string | undefined): WindowGroup | undefined {
  return groups.find((g) => g.key === saved) ?? groups[0];
}

export interface PaneRect {
  pane: PaneInfo;
  /** Fractions (0..1) of the window. */
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface WindowGeometry {
  rects: PaneRect[];
  /** Width over height of the window as it looks on screen (cells are taller than wide). */
  aspect: number;
  /** True when the server sent no positions and the panes are laid out as a plain grid. */
  fallback: boolean;
}

const FALLBACK_ASPECT = 1.6;

const hasPos = (p: PaneInfo): p is PaneInfo & { left: number; top: number } =>
  Number.isFinite(p.left) && Number.isFinite(p.top) && p.cols > 0 && p.rows > 0;

export function windowGeometry(panes: readonly PaneInfo[], cellAspect = 2): WindowGeometry {
  if (!panes.length) return { rects: [], aspect: FALLBACK_ASPECT, fallback: true };
  if (panes.every(hasPos)) {
    let W = 0;
    let H = 0;
    for (const p of panes) {
      W = Math.max(W, p.left! + p.cols);
      H = Math.max(H, p.top! + p.rows);
    }
    return {
      rects: panes.map((pane) => ({
        pane, x: pane.left! / W, y: pane.top! / H, w: pane.cols / W, h: pane.rows / H,
      })),
      aspect: W / (H * cellAspect),
      fallback: false,
    };
  }
  const cols = Math.ceil(Math.sqrt(panes.length));
  const rows = Math.ceil(panes.length / cols);
  return {
    rects: panes.map((pane, i) => ({
      pane, x: (i % cols) / cols, y: Math.floor(i / cols) / rows, w: 1 / cols, h: 1 / rows,
    })),
    aspect: FALLBACK_ASPECT,
    fallback: true,
  };
}

/** A place in the window with no pane in it, as fractions of the window. */
export interface Spare {
  x: number;
  y: number;
  w: number;
  h: number;
}

// tmux's 1-cell borders put a pane's left/top a hair past its grid line.
const SNAP_EPS = 0.05;

/**
 * Five panes are drawn as the 3×2 grid they came from (2×3 in a tall window), with the cell that
 * lost its pane returned as `spare`. tmux hands a closed pane's space to a neighbour, so each pane
 * takes the cell of its top-left corner. When two panes land in one cell the layout isn't a grid
 * (main-vertical, say), and it is drawn as tmux has it.
 */
export function keepSix(geo: WindowGeometry): WindowGeometry & { spare?: Spare } {
  if (geo.rects.length !== 5) return geo;
  const shapes: [number, number][] = geo.aspect >= 1 ? [[3, 2], [2, 3]] : [[2, 3], [3, 2]];
  for (const [cols, rows] of shapes) {
    const taken = new Set<number>();
    const rects: PaneRect[] = [];
    for (const r of geo.rects) {
      const col = Math.min(cols - 1, Math.floor(r.x * cols + SNAP_EPS));
      const row = Math.min(rows - 1, Math.floor(r.y * rows + SNAP_EPS));
      const cell = row * cols + col;
      if (taken.has(cell)) break;
      taken.add(cell);
      rects.push({ pane: r.pane, x: col / cols, y: row / rows, w: 1 / cols, h: 1 / rows });
    }
    if (rects.length < geo.rects.length) continue;
    const free = [0, 1, 2, 3, 4, 5].find((c) => !taken.has(c))!;
    const spare = { x: (free % cols) / cols, y: Math.floor(free / cols) / rows, w: 1 / cols, h: 1 / rows };
    return { ...geo, rects, spare };
  }
  return geo;
}

export interface Stage {
  /** Draw the layout turned 90° clockwise: the phone is upright but the layout is wide. */
  rotate: boolean;
  /** The biggest box of the layout's aspect that fits, in the frame's own (already turned) axes. */
  width: number;
  height: number;
}

/**
 * Fit a layout of `aspect` (width / height) into an availW × availH viewport. A portrait viewport
 * with a landscape layout rotates the frame 90° clockwise, so the layout reads upright once the
 * phone is turned with its top edge to the left. Then the frame is availH wide and availW tall.
 * Landscape viewports (rotation lock off) never rotate.
 */
export function fitStage(availW: number, availH: number, aspect: number): Stage {
  const rotate = availH > availW && aspect > 1;
  const w = rotate ? availH : availW;
  const h = rotate ? availW : availH;
  const width = Math.max(0, Math.min(w, h * aspect));
  return { rotate, width, height: aspect > 0 ? width / aspect : 0 };
}

// Same order as the dashboard: a pane waiting for input outranks a red alert (F31).
const URGENCY: StatusTone[] = ['needs', 'error', 'working'];

/** The most urgent tone among the panes (needs > error > working); undefined when all are neutral. */
export function urgentTone(panes: readonly PaneInfo[]): 'error' | 'needs' | 'working' | undefined {
  const tones = new Set(panes.map((p) => paneStatus(p).tone));
  return URGENCY.find((t) => tones.has(t)) as 'error' | 'needs' | 'working' | undefined;
}
