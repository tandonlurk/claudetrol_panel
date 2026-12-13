import { afterEach, describe, expect, it, vi } from 'vitest';
import { SETTLE_MS, sendGuard } from '../src/controls/guards';

/** Just enough of window for nav.ts: the hash, replace() and history.back(). */
function fakeWindow(hash = '#/') {
  const win = Object.assign(new EventTarget(), {
    location: { hash, replace(h: string) { win.location.hash = h; } },
    history: { back() {} },
  });
  return win;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

// F32: the first tap of a double tap on a card or a layout square opens the pane. The second landed
// on the focus view's quick keys (1, ^C, Esc ...), which act on a single tap: in the mock at 390x844,
// double taps 120 to 400 ms apart sent keys ["1"], ["Escape"] or ["BTab"] to the pane just opened.
describe('opening a pane', () => {
  it('holds its controls for the second tap of a double tap (F32)', async () => {
    const win = fakeWindow();
    vi.stubGlobal('window', win);
    const { openPane } = await import('../src/views/nav');

    expect(sendGuard.heldUntil('%7')).toBe(0);
    const before = Date.now();
    openPane('%7');
    const after = Date.now();

    expect(win.location.hash).toBe('#/p/%257');
    // QuickKeys, ModeControl and Send all ignore a tap while heldUntil(pane) is in the future.
    expect(sendGuard.heldUntil('%7')).toBeGreaterThanOrEqual(before + SETTLE_MS);
    expect(sendGuard.heldUntil('%7')).toBeLessThanOrEqual(after + SETTLE_MS);
    expect(SETTLE_MS).toBeGreaterThanOrEqual(400);
    // Only the opened pane: the others' controls are untouched.
    expect(sendGuard.heldUntil('%8')).toBe(0);
  });
});
