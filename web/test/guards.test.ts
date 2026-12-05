import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AckEntry } from '../src/contracts';
import type { StoreImpl } from '../src/data/store';
import {
  composerKey, createSendGuard, PENDING_HOLD_MS, SETTLE_MS, type ComposerKey,
} from '../src/controls/guards';
import { connectStore } from './fakes';

const P = '%1';

let t = 0;
const now = () => t;

/** An ack the test settles by hand. */
function ackLater(): { ack: Promise<AckEntry>; settle: (status?: 'ok' | 'failed') => Promise<void> } {
  let resolve!: (e: AckEntry) => void;
  const ack = new Promise<AckEntry>((r) => { resolve = r; });
  return {
    ack,
    // The guard's own .then was registered first, so it has run once this resolves.
    settle: async (status = 'ok') => {
      resolve({ id: 'c1', type: 'input', pane: P, status, sentAt: 0, settledAt: t });
      await ack;
    },
  };
}

// F22: the composer changes height at a send's ack (the confirm row goes, the text clears), which
// moved the quick keys under a double-tapping finger. F24: the second tap of a double tap on Send
// after the ack sent an Enter.
describe('the send guard', () => {
  beforeEach(() => { t = 1_000_000; });

  it('holds the pane while its send is pending, then SETTLE_MS after the ack', async () => {
    const g = createSendGuard(now);
    const s = ackLater();
    g.hold(P, s.ack);
    expect(g.heldUntil(P)).toBe(t + PENDING_HOLD_MS);
    t += 300;
    await s.settle('ok');
    expect(g.heldUntil(P)).toBe(t + SETTLE_MS);
  });

  it('a failed ack also ends the hold SETTLE_MS later', async () => {
    const g = createSendGuard(now);
    const s = ackLater();
    g.hold(P, s.ack);
    t += 50;
    await s.settle('failed');
    expect(g.heldUntil(P)).toBe(t + SETTLE_MS);
  });

  it('a pending send holds for at most PENDING_HOLD_MS, and the late ack holds again briefly', async () => {
    const g = createSendGuard(now);
    const s = ackLater();
    const start = t;
    g.hold(P, s.ack);
    expect(g.heldUntil(P)).toBe(start + PENDING_HOLD_MS);
    t = start + 15_000;
    await s.settle('ok');
    expect(g.heldUntil(P)).toBe(t + SETTLE_MS);
  });

  it("an older send's ack doesn't end a newer send's hold", async () => {
    const g = createSendGuard(now);
    const a = ackLater();
    const b = ackLater();
    g.hold(P, a.ack);
    t += 100;
    g.hold(P, b.ack);
    const newer = t + PENDING_HOLD_MS;
    t += 100;
    await a.settle('ok');
    expect(g.heldUntil(P)).toBe(newer);
    await b.settle('ok');
    expect(g.heldUntil(P)).toBe(t + SETTLE_MS);
  });

  it('a hold without a send (Cancel) lasts SETTLE_MS and never shortens a longer one', () => {
    const g = createSendGuard(now);
    g.hold(P);
    expect(g.heldUntil(P)).toBe(t + SETTLE_MS);
    g.hold(P, ackLater().ack);
    const pending = g.heldUntil(P);
    t += 10;
    g.hold(P);
    expect(g.heldUntil(P)).toBe(pending);
  });

  it('holds only that pane and tells subscribers', async () => {
    const g = createSendGuard(now);
    const seen: number[] = [];
    const off = g.subscribe(() => seen.push(g.heldUntil(P)));
    const s = ackLater();
    g.hold(P, s.ack);
    expect(g.heldUntil('%2')).toBe(0);
    await s.settle('ok');
    expect(seen).toEqual([t + PENDING_HOLD_MS, t + SETTLE_MS]);
    off();
    g.hold(P);
    expect(seen).toHaveLength(2);
  });
});

describe('the send guard with the store', () => {
  let store: StoreImpl | undefined;
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    store?.stop();
    store = undefined;
    vi.useRealTimers();
  });

  it('clears itself when the store times the ack out', async () => {
    const c = await connectStore();
    store = c.store;
    const g = createSendGuard();
    const s = c.store.sendInput(P, 'ls', true);
    const start = Date.now();
    g.hold(P, s.ack);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(c.store.getState().acks[s.id]).toMatchObject({ status: 'failed', error: 'timeout' });
    expect(g.heldUntil(P)).toBe(start + 20_000 + SETTLE_MS);
  });

  it('clears itself when the socket drops before the ack', async () => {
    const c = await connectStore();
    store = c.store;
    const g = createSendGuard();
    const s = c.store.sendKeys(P, ['Enter']);
    g.hold(P, s.ack);
    await vi.advanceTimersByTimeAsync(300);
    c.sockets[0]!.drop();
    await vi.advanceTimersByTimeAsync(0);
    expect(c.store.getState().acks[s.id]).toMatchObject({ status: 'failed', error: 'disconnected' });
    expect(g.heldUntil(P)).toBe(Date.now() + SETTLE_MS);
  });

  it("doesn't keep ^C away while an ack waits behind a slow history reply", async () => {
    const c = await connectStore();
    store = c.store;
    const g = createSendGuard();
    c.store.requestHistory(P, 5000);
    const s = c.store.sendInput(P, 'ls', true);
    g.hold(P, s.ack);
    await vi.advanceTimersByTimeAsync(PENDING_HOLD_MS);
    expect(c.store.getState().acks[s.id]?.status).toBe('pending');
    expect(g.heldUntil(P)).toBeLessThanOrEqual(Date.now());
  });
});

describe('composer keys', () => {
  const k = (over: Partial<ComposerKey>): ComposerKey => ({
    key: 'Enter', metaKey: false, ctrlKey: false, repeat: false, isComposing: false, ...over,
  });

  it('Cmd/Ctrl+Enter sends once per press: auto-repeat is ignored (F24)', () => {
    expect(composerKey(k({ metaKey: true }), false)).toBe('send');
    expect(composerKey(k({ ctrlKey: true }), true)).toBe('send');
    expect(composerKey(k({ metaKey: true, repeat: true }), false)).toBe('ignore');
    expect(composerKey(k({ ctrlKey: true, repeat: true }), true)).toBe('ignore');
  });

  it('leaves plain Enter and IME composition to the textarea', () => {
    expect(composerKey(k({}), false)).toBeUndefined();
    expect(composerKey(k({ repeat: true }), true)).toBeUndefined();
    expect(composerKey(k({ metaKey: true, isComposing: true }), false)).toBeUndefined();
  });

  it('Escape cancels the multi-line confirm only while it shows', () => {
    expect(composerKey(k({ key: 'Escape' }), true)).toBe('disarm');
    expect(composerKey(k({ key: 'Escape' }), false)).toBeUndefined();
  });
});
