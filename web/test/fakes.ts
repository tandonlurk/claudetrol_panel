// Fakes shared by the store-driven tests. Call vi.useFakeTimers() first.
import { expect, vi } from 'vitest';
import { PROTOCOL_VERSION, type ClientMsg, type PaneInfo, type ServerMsg } from '@claudetrol/shared';
import { createStore, type StoreImpl } from '../src/data/store';
import { SOCKET_CLOSED, SOCKET_OPEN, type SocketLike } from '../src/data/transport';

export const PANE: PaneInfo = {
  id: '%1', target: '0:1.1', session: '0', window: 1, index: 1, title: 'bash', cwd: '/tmp',
  command: 'bash', kind: 'shell', cols: 80, rows: 24, active: true,
};

export class FakeSocket implements SocketLike {
  readyState = 0;
  sent: ClientMsg[] = [];
  onopen: SocketLike['onopen'] = null;
  onmessage: SocketLike['onmessage'] = null;
  onclose: SocketLike['onclose'] = null;
  onerror: SocketLike['onerror'] = null;
  send(data: string): void { this.sent.push(JSON.parse(data) as ClientMsg); }
  close(): void { this.readyState = SOCKET_CLOSED; }
  /** The server accepts the socket and says hello. */
  accept(): void {
    this.readyState = SOCKET_OPEN;
    this.onopen?.({});
    this.deliver({ t: 'hello', protocol: PROTOCOL_VERSION, serverVersion: 'test', panes: [PANE] });
  }
  deliver(msg: ServerMsg): void { this.onmessage?.({ data: JSON.stringify(msg) }); }
  drop(code = 1006): void {
    this.readyState = SOCKET_CLOSED;
    this.onclose?.({ code });
  }
  sentOf(t: ClientMsg['t']): ClientMsg[] { return this.sent.filter((m) => m.t === t); }
}

/** A started store on fake sockets, with the first socket open. Stop it in afterEach. */
export async function connectStore(): Promise<{ store: StoreImpl; sockets: FakeSocket[] }> {
  const store = createStore();
  const sockets: FakeSocket[] = [];
  store.setTransport({
    checkSession: async () => ({ status: 'ok', info: { ok: true, serverVersion: 'test', protocol: PROTOCOL_VERSION } }),
    logout: async () => ({ status: 'ok' }),
    createSocket: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
    socketUrl: () => 'ws://test/ws',
    mock: false,
  });
  store.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(sockets).toHaveLength(1);
  sockets[0]!.accept();
  expect(store.getState().conn.status).toBe('open');
  return { store, sockets };
}
