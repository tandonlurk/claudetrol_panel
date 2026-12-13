// Pure geometry for the layout view: group panes into tmux windows, place them as fractions of
// the window, and fit the result to the phone (turned 90° when that fills the screen better).
import type { PaneInfo } from '@claudetrol/shared';
import { paneStatus, type StatusTone } from './panes';

export interface WindowGroup {
  /** "session:window", e.g. "0:1". */
  key: string;
  session: string;
  window: number;
  panes: PaneInfo[];
}

/** Windows in server order (the order their first pane appears), each with its panes in server order. */
export function groupWindows(panes: readonly PaneInfo[]): WindowGroup[] {
  const groups = new Map<string, WindowGroup>();
  for (const p of panes) {
    const key = `${p.session}:${p.window}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { key, session: p.session, window: p.window, panes: [] }));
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
