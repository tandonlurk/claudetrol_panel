import { describe, expect, it } from 'vitest';
import type { PaneInfo } from '@claudetrol/shared';
import { paneLabel, paneTarget } from '../src/controls/util';

const pane = (over: Partial<PaneInfo> = {}): PaneInfo => ({
  id: '%3', target: '0:1.3', session: '0', window: 1, index: 3, title: '✳ Fix the tests',
  cwd: '/Users/me/dev/app', command: 'claude', kind: 'claude', cols: 100, rows: 30, active: false,
  ...over,
});

describe('toast labels (F17)', () => {
  it('shows the target beside the title the program set', () => {
    const p = pane();
    const label = paneLabel(p, p.id);
    expect(label).toBe('Fix the tests');
    expect(paneTarget(p, label)).toBe('0:1.3');
  });

  it("a title copying another pane's target still gets the real target", () => {
    const p = pane({ title: '0:1.1' });
    const label = paneLabel(p, p.id);
    expect(label).toBe('0:1.1');
    expect(paneTarget(p, label)).toBe('0:1.3');
  });

  it('shows the target once when the label already is the target', () => {
    const p = pane({ title: '✳ ' });
    const label = paneLabel(p, p.id);
    expect(label).toBe('0:1.3');
    expect(paneTarget(p, label)).toBeUndefined();
  });

  it('an unknown pane: its id, no target', () => {
    expect(paneLabel(undefined, '%9')).toBe('%9');
    expect(paneTarget(undefined, '%9')).toBeUndefined();
  });
});
