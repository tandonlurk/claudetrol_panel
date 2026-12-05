import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoreImpl } from '../src/data/store';
import { connectStore, type FakeSocket } from './fakes';

let store: StoreImpl;
let sockets: FakeSocket[];

async function connect(): Promise<FakeSocket> {
  ({ store, sockets } = await connectStore());
  return sockets[0]!;
}

/** window and document, so the store listens for pageshow (the foreground probe). */
function fakeBrowser(): EventTarget {
  const win = new EventTarget();
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
  return win;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  store?.stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// An 8 MiB history reply (P6) takes about 67 s at 1 Mbit/s, and everything after it on the socket
// (pongs, acks) waits for it. Our own timeouts must not abort the pull.
describe('a history reply on a slow link', () => {
  it('neither the silence watchdog nor an ack timeout cuts it off', async () => {
    const s = await connect();
    const h = store.requestHistory('%1', 5000);
    const i = store.sendInput('%1', 'ls', true);
    await vi.advanceTimersByTimeAsync(110_000);
    expect(sockets).toHaveLength(1);
    expect(store.getState().conn.status).toBe('open');
    expect(store.getState().acks[h.id]?.status).toBe('pending');
    expect(store.getState().acks[i.id]?.status).toBe('pending');

    s.deliver({ t: 'screen', pane: '%1', seq: 1, lines: ['old', 'new'], history: true });
    s.deliver({ t: 'ack', id: h.id, ok: true });
    s.deliver({ t: 'ack', id: i.id, ok: true });
    expect(store.getState().history['%1']).toMatchObject({ status: 'ready', lines: ['old', 'new'] });
    expect(store.getState().acks[i.id]?.status).toBe('ok');
  });

  it('the usual limits come back once the reply is in', async () => {
    const s = await connect();
    const h = store.requestHistory('%1', 5000);
    await vi.advanceTimersByTimeAsync(60_000);
    s.deliver({ t: 'screen', pane: '%1', seq: 1, lines: ['x'], history: true });
    s.deliver({ t: 'ack', id: h.id, ok: true });

    const i = store.sendInput('%1', 'ls', true);
    await vi.advanceTimersByTimeAsync(21_000);
    expect(store.getState().acks[i.id]).toMatchObject({ status: 'failed', error: 'timeout' });
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30_000); // 51 s without a message
    expect(sockets).toHaveLength(2);
  });

  it('still gives up when the reply never comes', async () => {
    await connect();
    store.requestHistory('%1', 5000);
    await vi.advanceTimersByTimeAsync(119_000);
    expect(store.getState().history['%1']?.status).toBe('loading');
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(7_000);
    expect(store.getState().history['%1']?.status).toBe('failed');
    expect(sockets).toHaveLength(2);
  });

  it('a reconnect never asks for history again by itself', async () => {
    const s = await connect();
    store.requestHistory('%1', 5000);
    s.drop();
    expect(store.getState().history['%1']).toMatchObject({ status: 'failed', error: 'disconnected' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets).toHaveLength(2);
    sockets[1]!.accept();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sockets).toHaveLength(2);
    expect(sockets[1]!.sentOf('history')).toHaveLength(0);
    expect(store.getState().history['%1']?.status).toBe('failed');
  });
});

describe('the foreground probe', () => {
  it('reconnects when its ping goes unanswered', async () => {
    const win = fakeBrowser();
    const s = await connect();
    await vi.advanceTimersByTimeAsync(1_000);
    win.dispatchEvent(new Event('pageshow'));
    expect(s.sentOf('ping')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sockets).toHaveLength(2);
  });

  it('is skipped while a history reply is due, since its pong would wait behind it', async () => {
    const win = fakeBrowser();
    const s = await connect();
    store.requestHistory('%1', 5000);
    await vi.advanceTimersByTimeAsync(1_000);
    win.dispatchEvent(new Event('pageshow'));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(s.sentOf('ping')).toHaveLength(0);
    expect(sockets).toHaveLength(1);
  });
});
