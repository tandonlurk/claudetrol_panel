// An in-memory WebSocket look-alike connected to MockServer, with a little latency.
// Messages keep their order in both directions. No DOM: timers only.
import {
  SOCKET_CLOSED, SOCKET_CLOSING, SOCKET_CONNECTING, SOCKET_OPEN, type SocketLike,
} from '../data/transport';
import { rand } from './ansi';
import type { MockConn, MockServer } from './server';

type Timer = ReturnType<typeof setTimeout>;

export class MockSocket implements SocketLike {
  readyState = SOCKET_CONNECTING;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;

  private readonly server: MockServer;
  private readonly latency = rand(12, 35);
  private conn: MockConn | null = null;
  private readonly timers = new Set<Timer>();
  private inbox: string[] = [];
  private outbox: string[] = [];

  constructor(server: MockServer) {
    this.server = server;
    this.after(rand(30, 80), () => this.handshake());
  }

  send(data: string): void {
    if (this.readyState === SOCKET_CONNECTING) throw new Error("InvalidStateError: Failed to execute 'send' on 'WebSocket': Still in CONNECTING state.");
    if (this.readyState !== SOCKET_OPEN) return;
    this.outbox.push(String(data));
    if (this.outbox.length === 1) this.after(this.latency, () => this.flushOutbox());
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === SOCKET_CLOSING || this.readyState === SOCKET_CLOSED) return;
    if (this.conn) this.server.release(this.conn);
    this.finish(code, reason, 10);
  }

  private after(ms: number, fn: () => void): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    this.timers.add(t);
  }

  private handshake(): void {
    if (this.readyState !== SOCKET_CONNECTING) return;
    const conn = this.server.accept({
      deliver: (json) => this.fromServer(json),
      drop: (code) => this.dropped(code),
    });
    if (!conn) {
      // A refused upgrade: the browser fires error, then close with 1006.
      this.readyState = SOCKET_CLOSED;
      this.onerror?.({ type: 'error' });
      this.onclose?.({ code: 1006, reason: '' });
      return;
    }
    this.conn = conn;
    this.readyState = SOCKET_OPEN;
    this.onopen?.({ type: 'open' });
  }

  private fromServer(json: string): void {
    this.inbox.push(json);
    if (this.inbox.length === 1) this.after(this.latency, () => this.flushInbox());
  }

  private flushInbox(): void {
    const msgs = this.inbox;
    this.inbox = [];
    for (const data of msgs) {
      if (this.readyState !== SOCKET_OPEN) return;
      this.onmessage?.({ data });
    }
  }

  private flushOutbox(): void {
    const msgs = this.outbox;
    this.outbox = [];
    for (const m of msgs) {
      if (!this.conn?.open) return;
      this.server.receive(this.conn, m);
    }
  }

  /** Server side went away (network loss, 1006) or closed the socket with `code` (4401: session ended). */
  private dropped(code = 1006): void {
    if (this.readyState === SOCKET_CLOSING || this.readyState === SOCKET_CLOSED) return;
    this.finish(code, code === 4401 ? 'signed out' : '', rand(5, 25));
  }

  private finish(code: number, reason: string, delay: number): void {
    this.conn = null;
    this.readyState = SOCKET_CLOSING;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.inbox = [];
    this.outbox = [];
    this.after(delay, () => {
      this.readyState = SOCKET_CLOSED;
      this.onclose?.({ code, reason });
    });
  }
}
