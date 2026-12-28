import { MAX_HISTORY_LINES } from '@claudetrol/shared';
import { describe, expect, it } from 'vitest';
import type { PaneHistory } from '../src/contracts';
import { FIRST_HISTORY_LINES, hasMoreHistory, nextHistoryLines } from '../src/lib/panes';

const ready = (requestedLines: number, count: number): PaneHistory => ({
  status: 'ready',
  lines: Array.from({ length: count }, (_, i) => `line ${i}`),
  requestedLines,
});

describe('history pulls', () => {
  it('asks for FIRST_HISTORY_LINES first, then for the most', () => {
    expect(nextHistoryLines(undefined)).toBe(FIRST_HISTORY_LINES);
    expect(nextHistoryLines(ready(FIRST_HISTORY_LINES, FIRST_HISTORY_LINES + 40))).toBe(MAX_HISTORY_LINES);
  });

  it('offers more only after a full reply below the maximum', () => {
    expect(hasMoreHistory(ready(FIRST_HISTORY_LINES, FIRST_HISTORY_LINES + 40))).toBe(true);
    expect(hasMoreHistory(ready(MAX_HISTORY_LINES, MAX_HISTORY_LINES + 40))).toBe(false);
  });

  it('takes a short reply as all there is (F20)', () => {
    // The pane has less scrollback, or the server dropped the oldest lines to fit its size cap.
    const short = ready(FIRST_HISTORY_LINES, 1200);
    expect(hasMoreHistory(short)).toBe(false);
    // Nothing re-requests on its own; the user's next pull is a refresh at the maximum.
    expect(nextHistoryLines(short)).toBe(MAX_HISTORY_LINES);
    expect(hasMoreHistory(ready(MAX_HISTORY_LINES, 1200))).toBe(false);
  });

  it('offers no more after a truncated reply, however many lines it holds (F20)', () => {
    const cut: PaneHistory = { ...ready(FIRST_HISTORY_LINES, FIRST_HISTORY_LINES + 10), truncated: true };
    expect(hasMoreHistory(cut)).toBe(false);
  });

  it('starts over after an empty reply', () => {
    expect(nextHistoryLines(ready(FIRST_HISTORY_LINES, 0))).toBe(FIRST_HISTORY_LINES);
  });

  it('retries a failed request as it was', () => {
    const failed: PaneHistory = { status: 'failed', lines: [], requestedLines: MAX_HISTORY_LINES, error: 'busy' };
    expect(nextHistoryLines(failed)).toBe(MAX_HISTORY_LINES);
    expect(nextHistoryLines({ ...failed, requestedLines: 0 })).toBe(FIRST_HISTORY_LINES);
  });
});
