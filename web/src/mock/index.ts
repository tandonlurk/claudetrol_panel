/**
 * In-browser mock of the Claudetrol server, enabled with `?mock=1` on the Vite dev server (main.tsx
 * loads this chunk only then; production builds don't contain it, F14). It implements
 * docs/PROTOCOL.md end to end: session check, hello, subscribe/live/preview
 * screens, panes, events, acks, setMode cycling, history, ping/pong and error handling. Four panes
 * (%0 Claude asking for permission, %2 dev-server log, %1 Claude in auto mode, %3 idle zsh) run a
 * scenario on their own.
 *
 * `?mock=1&six=1` shows six panes in a 3x2 window; `&five=1` the same window with its last pane closed.
 *
 * `&nopanes=1`: tmux has no session. `&alone=1`: only this browser is signed in, as on a first run.
 * `&tunnel=starting` (or `retrying`, `off`): no code to scan yet (P19).
 * `&mac=1`: another Mac is in the panel (`&macoffline=1`: but can't be reached). `&viewer=1`: another Mac shows this one's
 * panes. `&nobody=1`: "Add a Mac" never finds one; otherwise it does after 2.5 s (P20).
 *
 * `&full=1`: the other Mac has almost no room for files; `&nofiles=1`: file sharing is off (P16).
 *
 * Debug handle, from the browser console:
 *   __ctMock.disconnect()              drop the socket like a network loss (the app reconnects)
 *   __ctMock.down(ms)                  server unreachable for ms: refuses sockets and session checks (backoff)
 *   __ctMock.unauthorized(on = true)   session ended: open sockets close with 4401, /api/session answers 401
 *   __ctMock.rateLimited(on = true)    /api/session answers 429 and sockets are refused while on (P3)
 *   __ctMock.logout()                  what the Sign out button calls (POST /api/logout)
 *   __ctMock.needsInput(paneId = '%0') open a permission dialog on a Claude pane now
 *   __ctMock.setState(paneId, 'working' | 'idle')   'idle' finishes the turn cleanly (the square goes "ready")
 *   __ctMock.alert(paneId = '%1', kind = 'limit')  end the turn with a red result: 'interrupted' | 'limit' | 'api_error' (the card goes red until the next turn)
 *   __ctMock.busy(paneId, on)          with &six=1: start or end a codex (%2) or agy (%3) turn
 *   __ctMock.incoming()                a nearby phone asks to send files (P16)
 *   __ctMock.join(name = 'iPhone', type = 'phone')  someone scans the code on the Devices screen (P19)
 *   __ctMock.tunnel(state)             'up' | 'starting' | 'retrying' | 'off'
 *   __ctMock.codeExpiry(ms)            how long the next codes last
 *   __ctMock.pairIncoming(mac = 'studio')  another Mac asks to add this one (P20)
 *   __ctMock.pairFail(error?)          adding a Mac fails
 *   __ctMock.pairBlocked()             macOS keeps this Mac from looking around the network
 *   __ctMock.truncateHistory(keep = 0) history replies keep only the newest `keep` lines, as too long; false = whole
 *   __ctMock.speed(factor)             scenario speed (2 = twice as fast); protocol timing is unchanged
 *   __ctMock.pause() / resume()        freeze the scenario (input still works)
 *   __ctMock.restart()                 server restart: drops sockets and restarts every seq at 1
 *   __ctMock.server                    the MockServer itself
 *
 * Start in a P3 state from the URL (no server needed):
 *   ?mock=1&signedOut=1                signed out (401): the "Signed out" card, no automatic retries
 *   ?mock=1&limited=1                  rate-limited (429): the "Too many attempts" card and its countdown
 * "Check again" / "Try again" stay refused until __ctMock.unauthorized(false) / rateLimited(false).
 */
import type { ClaudeAlertKind, DeviceType, TunnelState } from '@claudetrol/shared';
import { setTransport } from '../data';
import type { LogoutResult } from '../data';
import { MockServer } from './server';
import { MockSocket } from './socket';

export interface MockHandle {
  disconnect(): void;
  down(ms: number): void;
  unauthorized(on?: boolean): void;
  rateLimited(on?: boolean): void;
  logout(): Promise<LogoutResult>;
  needsInput(paneId?: string): boolean;
  setState(paneId: string, state: 'working' | 'idle'): boolean;
  alert(paneId?: string, kind?: ClaudeAlertKind): boolean;
  busy(paneId: string, on: boolean): boolean;
  incoming(): void;
  join(name?: string, type?: DeviceType): void;
  tunnel(state: TunnelState): void;
  codeExpiry(ms: number): void;
  pairIncoming(mac?: string): void;
  pairFail(error?: string): void;
  pairBlocked(): void;
  truncateHistory(keep?: number | false): void;
  speed(factor: number): void;
  pause(): void;
  resume(): void;
  restart(): void;
  server: MockServer;
}

declare global {
  interface Window {
    __ctMock?: MockHandle;
  }
}

/** Point the data layer at a fresh mock server. Call before startStore(). Idempotent. */
export function installMock(): MockHandle {
  if (window.__ctMock) return window.__ctMock;
  const params = new URLSearchParams(location.search);
  const flag = (name: string): boolean => params.get(name) === '1';
  const tunnel = (['starting', 'retrying', 'off'] as const).find((s) => s === params.get('tunnel'));
  const server = new MockServer({
    six: flag('six'), five: flag('five'), full: flag('full'), nofiles: flag('nofiles'), nopanes: flag('nopanes'),
    devices: {
      alone: flag('alone'), viewer: flag('viewer'), nobody: flag('nobody'), ...(tunnel ? { tunnel } : {}),
      ...(flag('macoffline') ? { mac: 'offline' } : flag('mac') ? { mac: 'online' } : {}),
    },
  });
  // P3 states from the URL, set before the store's first session check.
  if (params.get('signedOut') === '1') server.setUnauthorized(true);
  if (params.get('limited') === '1') server.setRateLimited(true);
  setTransport({
    mock: true,
    checkSession: () => server.checkSession(),
    logout: () => server.logout(),
    createSocket: () => new MockSocket(server),
  });
  const handle: MockHandle = {
    disconnect: () => server.disconnect(),
    down: (ms) => server.down(ms),
    unauthorized: (on = true) => server.setUnauthorized(on),
    rateLimited: (on = true) => server.setRateLimited(on),
    logout: () => server.logout(),
    needsInput: (paneId = '%0') => server.needsInput(paneId),
    setState: (paneId, state) => server.setState(paneId, state),
    alert: (paneId = '%1', kind = 'limit') => server.alert(paneId, kind),
    busy: (paneId, on) => server.busy(paneId, on),
    incoming: () => server.files?.incoming(),
    join: (name, type) => server.devices.join(name, type),
    tunnel: (state) => server.devices.setTunnel(state),
    codeExpiry: (ms) => server.devices.setExpiry(ms),
    pairIncoming: (mac) => server.devices.pairIncoming(mac),
    pairFail: (error) => server.devices.pairFail(error),
    pairBlocked: () => server.devices.pairBlocked(),
    truncateHistory: (keep = 0) => server.truncateHistory(keep),
    speed: (factor) => server.speed(factor),
    pause: () => server.pause(),
    resume: () => server.resume(),
    restart: () => server.restart(),
    server,
  };
  window.__ctMock = handle;
  return handle;
}
