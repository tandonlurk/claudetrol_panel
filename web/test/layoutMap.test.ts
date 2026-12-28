import { describe, expect, it } from 'vitest';
import type { PaneInfo } from '@claudetrol/shared';
import { fitStage, groupWindows, keepSix, pickWindow, urgentTone, windowGeometry } from '../src/lib/layoutMap';

const pane = (over: Partial<PaneInfo> = {}): PaneInfo => ({
  id: '%1', target: '0:1.1', session: '0', window: 1, index: 1, title: '', cwd: '/', command: 'zsh',
  kind: 'shell', cols: 100, rows: 30, active: false, ...over,
});

// A 213x60 window split 2x2; tmux's 1-cell borders are the gaps.
const grid = [
  pane({ id: '%1', index: 1, left: 0, top: 0, cols: 104, rows: 29 }),
  pane({ id: '%2', index: 2, left: 0, top: 30, cols: 104, rows: 30 }),
  pane({ id: '%3', index: 3, left: 105, top: 0, cols: 108, rows: 29 }),
  pane({ id: '%4', index: 4, left: 105, top: 30, cols: 108, rows: 30 }),
];

describe('groupWindows', () => {
  it('groups by session:window in server order', () => {
    const ps = [
      pane({ id: '%1', session: '0', window: 1 }),
      pane({ id: '%2', session: '1', window: 1 }),
      pane({ id: '%3', session: '0', window: 1 }),
      pane({ id: '%4', session: '0', window: 2 }),
    ];
    const g = groupWindows(ps);
    expect(g.map((x) => x.key)).toEqual(['0:1', '1:1', '0:2']);
    expect(g[0].panes.map((p) => p.id)).toEqual(['%1', '%3']);
  });
  it('is empty for no panes', () => expect(groupWindows([])).toEqual([]));
});

describe('windowGeometry', () => {
  it('places a 2x2 split as fractions of the window', () => {
    const g = windowGeometry(grid);
    expect(g.fallback).toBe(false);
    expect(g.aspect).toBeCloseTo(213 / (60 * 2));
    const [a, b, c, d] = g.rects;
    expect(a).toMatchObject({ x: 0, y: 0 });
    expect(a.w).toBeCloseTo(104 / 213);
    expect(a.h).toBeCloseTo(29 / 60);
    expect(b.y).toBeCloseTo(30 / 60);
    expect(b.h).toBeCloseTo(30 / 60);
    expect(c.x).toBeCloseTo(105 / 213);
    expect(c.w).toBeCloseTo(108 / 213);
    expect(d.x + d.w).toBeCloseTo(1);
    expect(d.y + d.h).toBeCloseTo(1);
  });
  it('honours the cell aspect', () => {
    expect(windowGeometry(grid, 1).aspect).toBeCloseTo(213 / 60);
  });
  it('falls back to a grid when a pane has no position', () => {
    const ps = [1, 2, 3, 4, 5].map((i) => pane({ id: `%${i}`, index: i }));
    ps[0] = { ...ps[0], left: 0, top: 0 };
    const g = windowGeometry(ps);
    expect(g.fallback).toBe(true);
    expect(g.aspect).toBeCloseTo(1.6);
    // 5 panes: 3 columns, 2 rows.
    expect(g.rects[0]).toMatchObject({ x: 0, y: 0, w: 1 / 3, h: 1 / 2 });
    expect(g.rects[3]).toMatchObject({ x: 0, y: 1 / 2 });
    expect(g.rects[4].x).toBeCloseTo(1 / 3);
  });
  it('a single pane fills the window', () => {
    const g = windowGeometry([pane({ left: 0, top: 0, cols: 200, rows: 50 })]);
    expect(g.rects[0]).toMatchObject({ x: 0, y: 0, w: 1, h: 1 });
    expect(g.aspect).toBeCloseTo(2);
  });
  it('handles no panes', () => {
    expect(windowGeometry([]).rects).toEqual([]);
  });
});

// A 302x60 window split 3x2, numbered like tmux: columns first.
const six = [
  pane({ id: '%1', index: 1, left: 0, top: 0, cols: 100, rows: 29 }),
  pane({ id: '%2', index: 2, left: 0, top: 30, cols: 100, rows: 30 }),
  pane({ id: '%3', index: 3, left: 101, top: 0, cols: 100, rows: 29 }),
  pane({ id: '%4', index: 4, left: 101, top: 30, cols: 100, rows: 30 }),
  pane({ id: '%5', index: 5, left: 202, top: 0, cols: 100, rows: 29 }),
  pane({ id: '%6', index: 6, left: 202, top: 30, cols: 100, rows: 30 }),
];
const without = (id: string) => six.filter((p) => p.id !== id);
const cellOf = (g: ReturnType<typeof keepSix>, id: string) => {
  const r = g.rects.find((x) => x.pane.id === id)!;
  return [Math.round(r.x * 3), Math.round(r.y * 2)];
};

describe('keepSix', () => {
  it('keeps the 3x2 grid when the last pane closes, and the hole is spare', () => {
    // tmux gives %6's space to %5, which now runs the full height.
    const ps = without('%6').map((p) => (p.id === '%5' ? { ...p, rows: 60 } : p));
    const g = keepSix(windowGeometry(ps));
    expect(g.rects.map((r) => cellOf(g, r.pane.id))).toEqual([[0, 0], [0, 1], [1, 0], [1, 1], [2, 0]]);
    expect(g.rects.every((r) => r.w === 1 / 3 && r.h === 1 / 2)).toBe(true);
    expect(g.spare).toEqual({ x: 2 / 3, y: 1 / 2, w: 1 / 3, h: 1 / 2 });
  });
  it('puts the spare where a middle pane was', () => {
    // %3 closed: %4 takes the whole middle column.
    const ps = without('%3').map((p) => (p.id === '%4' ? { ...p, top: 0, rows: 60 } : p));
    const g = keepSix(windowGeometry(ps));
    expect(cellOf(g, '%4')).toEqual([1, 0]);
    expect(g.spare).toMatchObject({ x: 1 / 3, y: 1 / 2 });
  });
  it("snaps tmux's tiled five (a wider bottom row) to the grid", () => {
    const ps = [
      ...six.filter((p) => p.top === 0),
      pane({ id: '%7', index: 4, left: 0, top: 30, cols: 150, rows: 30 }),
      pane({ id: '%8', index: 5, left: 151, top: 30, cols: 151, rows: 30 }),
    ];
    const g = keepSix(windowGeometry(ps));
    expect(cellOf(g, '%7')).toEqual([0, 1]);
    expect(cellOf(g, '%8')).toEqual([1, 1]);
    expect(g.spare).toMatchObject({ x: 2 / 3, y: 1 / 2 });
  });
  it('uses 2x3 in a tall window', () => {
    const tall = [0, 1, 2].flatMap((row) => [0, 1].map((col) => pane({
      id: `%${row * 2 + col}`, left: col * 41, top: row * 41, cols: 40, rows: 40,
    }))).slice(0, 5);
    const g = keepSix(windowGeometry(tall));
    expect(g.spare).toEqual({ x: 1 / 2, y: 2 / 3, w: 1 / 2, h: 1 / 3 });
  });
  it('leaves a layout that is not a grid alone', () => {
    // main-vertical: one big pane on the left, four stacked on the right.
    const ps = [
      pane({ id: '%1', left: 0, top: 0, cols: 150, rows: 60 }),
      ...[0, 1, 2, 3].map((i) => pane({ id: `%${i + 2}`, left: 151, top: i * 15, cols: 151, rows: 14 })),
    ];
    const geo = windowGeometry(ps);
    expect(keepSix(geo)).toBe(geo);
  });
  it('only touches five-pane windows', () => {
    const geo = windowGeometry(six);
    expect(keepSix(geo)).toBe(geo);
    expect(keepSix(windowGeometry(grid)).spare).toBeUndefined();
  });
});

describe('fitStage', () => {
  it('rotates a landscape layout on a portrait viewport', () => {
    const s = fitStage(390, 800, 2.5);
    expect(s.rotate).toBe(true);
    // Frame is 800 wide and 390 tall: the layout is width-limited.
    expect(s.width).toBeCloseTo(800);
    expect(s.height).toBeCloseTo(320);
  });
  it('limits by the short side after turning', () => {
    const s = fitStage(390, 800, 1.2);
    expect(s.rotate).toBe(true);
    expect(s.height).toBeCloseTo(390);
    expect(s.width).toBeCloseTo(468);
  });
  it('does not rotate a landscape viewport', () => {
    const s = fitStage(800, 390, 2.5);
    expect(s.rotate).toBe(false);
    expect(s.width).toBeCloseTo(800);
    expect(s.height).toBeCloseTo(320);
  });
  it('does not rotate a portrait layout', () => {
    const s = fitStage(390, 800, 0.6);
    expect(s.rotate).toBe(false);
    expect(s.width).toBeCloseTo(390);
    expect(s.height).toBeCloseTo(650);
  });
  it('does not rotate a square viewport', () => {
    expect(fitStage(500, 500, 2).rotate).toBe(false);
  });
});

describe('pickWindow', () => {
  const groups = groupWindows([pane({ session: '0', window: 1 }), pane({ id: '%2', session: '1', window: 1 })]);
  it('prefers the saved window', () => expect(pickWindow(groups, '1:1')?.key).toBe('1:1'));
  it('falls back to the first', () => {
    expect(pickWindow(groups, '9:9')?.key).toBe('0:1');
    expect(pickWindow(groups, undefined)?.key).toBe('0:1');
  });
  it('is undefined with no windows', () => expect(pickWindow([], '0:1')).toBeUndefined());
});

describe('urgentTone', () => {
  const claude = (state: 'working' | 'needs_input' | 'idle', alert?: 'limit' | 'interrupted'): PaneInfo =>
    pane({ kind: 'claude', claude: { state, mode: 'default', ...(alert ? { alert: { kind: alert, text: 'x' } } : {}) } });
  it('ranks needs above working and nothing for neutral panes', () => {
    expect(urgentTone([claude('working'), claude('needs_input')])).toBe('needs');
    expect(urgentTone([claude('working')])).toBe('working');
    expect(urgentTone([claude('idle'), pane()])).toBeUndefined();
  });
  it('ranks needs above an alert, as the dashboard does (F31)', () => {
    // A window with one pane waiting on a prompt and another showing "interrupted" gets a yellow dot.
    expect(urgentTone([claude('idle', 'interrupted'), claude('needs_input')])).toBe('needs');
    expect(urgentTone([claude('needs_input', 'limit')])).toBe('needs');
    expect(urgentTone([claude('working'), claude('idle', 'limit')])).toBe('error');
  });
});

describe('groupWindows with peers (P15)', () => {
  const mk = (id: string, host?: string): PaneInfo => ({
    id, target: '0:1.1', session: '0', window: 1, index: 1, title: '', cwd: '/', command: 'zsh', kind: 'shell',
    cols: 80, rows: 24, active: true, ...(host ? { host } : {}),
  });
  it('keeps two Macs\' "0:1" apart and labels them', () => {
    const g = groupWindows([mk('%0'), mk('air:%0', 'air'), mk('air:%1', 'air')], 'studio');
    expect(g.map((x) => [x.key, x.label, x.panes.length])).toEqual([['0:1', 'studio 0:1', 1], ['air|0:1', 'air 0:1', 2]]);
  });
  it('is unchanged without a local name', () => {
    expect(groupWindows([mk('%0')]).map((x) => [x.key, x.label])).toEqual([['0:1', '0:1']]);
  });
});
