// Public data API (see contracts.ts). B2 and B3 import from here.
import { useSyncExternalStore } from 'react';
import type { HostInfo, PaneId, PaneInfo } from '@claudetrol/shared';
import type {
  AckEntry, CommandType, Commands, ConnState, DevicesState, FilesState, PaneHistory, PaneScreen, Store, StoreState,
} from '../contracts';
import { createStore } from './store';
import type { Transport } from './transport';

export type { LogoutResult, SessionResult, SocketLike, Transport } from './transport';
export { SOCKET_CLOSED, SOCKET_CLOSING, SOCKET_CONNECTING, SOCKET_OPEN } from './transport';

const impl = createStore();

export const store: Store = impl;
export const commands: Commands = impl;

/** Check the session and connect. main.tsx calls it once, after the mock (if any) is installed. */
export function startStore(): void {
  impl.start();
}

/** Replace the session check and/or socket factory (the in-browser mock). Call before startStore(). */
export function setTransport(t: Partial<Transport>): void {
  impl.setTransport(t);
}

// Console handle, dev builds only (F17).
if (import.meta.env.DEV && typeof window !== 'undefined') {
  (window as unknown as { __ctStore?: Store }).__ctStore = impl;
}

// ---------- hooks ----------
// Selectors must return values that already live in the state (stable references), never new arrays
// or objects, or useSyncExternalStore re-renders forever.

const subscribe = (listener: () => void) => impl.subscribeState(listener);

export function useStore<T>(selector: (s: StoreState) => T): T {
  return useSyncExternalStore(subscribe, () => selector(impl.getState()));
}

export const usePanes = (): PaneInfo[] => useStore((s) => s.panes);

/** P15. The Macs behind the pane list; one entry (or none) unless the server has peers. */
export const useHosts = (): HostInfo[] => useStore((s) => s.hosts);

export const useFiles = (): FilesState => useStore((s) => s.files);

/** P19. Only DevicesView asks for the list, so it's absent until that view has been open. */
export const useDevices = (): DevicesState => useStore((s) => s.devices);

export const usePane = (id: PaneId | undefined): PaneInfo | undefined =>
  useStore((s) => (id === undefined ? undefined : s.panes.find((p) => p.id === id)));

export const useScreen = (id: PaneId | undefined): PaneScreen | undefined =>
  useStore((s) => (id === undefined ? undefined : s.screens[id]));

export const useHistory = (id: PaneId | undefined): PaneHistory | undefined =>
  useStore((s) => (id === undefined ? undefined : s.history[id]));

export const useConn = (): ConnState => useStore((s) => s.conn);

export const useAck = (id: string | undefined): AckEntry | undefined =>
  useStore((s) => (id === undefined ? undefined : s.acks[id]));

export const useLatestAck = (pane: PaneId | undefined, type: CommandType): AckEntry | undefined =>
  useStore((s) => {
    if (pane === undefined) return undefined;
    const id = s.latestAck[`${pane}|${type}`];
    return id === undefined ? undefined : s.acks[id];
  });
