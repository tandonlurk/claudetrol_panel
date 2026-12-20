// Which Claude panes finished a turn that nobody has looked at yet. The protocol has no such state,
// so it is tracked here from the changes between pane lists.
import { useSyncExternalStore } from 'react';
import type { PaneId, PaneInfo } from '@claudetrol/shared';
import type { ConnStatus } from '../contracts';
import { store } from '../data';

type Known = 'working' | 'needs_input' | 'idle';

export function createReadyTracker() {
  /** Last known state per Claude pane; 'unknown' never overwrites it. */
  const last = new Map<PaneId, Known>();
  let ready: ReadonlySet<PaneId> = new Set();
  const listeners = new Set<() => void>();

  const set = (next: Set<PaneId>) => {
    if (next.size === ready.size && [...next].every((id) => ready.has(id))) return;
    ready = next;
    listeners.forEach((l) => l());
  };

  return {
    get: (): ReadonlySet<PaneId> => ready,
    subscribe(l: () => void): () => void {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    /**
     * Feed every state change. A pane the tracker hasn't seen has no earlier state, so the first list
     * only sets the baseline. A list from a socket that isn't open is ignored, so state survives
     * reconnects.
     */
    update(panes: readonly PaneInfo[], status: ConnStatus): void {
      if (status === 'unauthorized' || status === 'rate_limited') {
        last.clear();
        set(new Set());
        return;
      }
      if (status !== 'open') return;
      const next = new Set(ready);
      const seen = new Set<PaneId>();
      for (const p of panes) {
        // codex and agy only say whether they're busy (P13).
        const status = p.kind === 'claude' ? p.claude
          : p.agent ? { state: p.busy ? 'working' as const : 'idle' as const, alert: undefined }
          : undefined;
        if (!status) continue;
        seen.add(p.id);
        const { state, alert } = status;
        if (state === 'working' || state === 'needs_input') {
          last.set(p.id, state);
          next.delete(p.id);
        } else if (alert) {
          // A turn that ended badly is red, not ready, also once the alert goes away.
          last.set(p.id, 'idle');
          next.delete(p.id);
        } else if (state === 'idle') {
          const before = last.get(p.id);
          if (before === 'working' || before === 'needs_input') next.add(p.id);
          last.set(p.id, 'idle');
        }
      }
      for (const id of last.keys()) if (!seen.has(id)) last.delete(id);
      for (const id of next) if (!seen.has(id)) next.delete(id);
      set(next);
    },
    ack(id: PaneId): void {
      if (!ready.has(id)) return;
      const next = new Set(ready);
      next.delete(id);
      set(next);
    },
    ackAll(): void {
      set(new Set());
    },
  };
}

const tracker = createReadyTracker();

/** Starts watching the store; returns the cleanup. App calls it once, so it outlives view switches. */
export function watchReady(): () => void {
  const check = () => {
    const { panes, conn } = store.getState();
    tracker.update(panes, conn.status);
  };
  check();
  return store.subscribeState(check);
}

export function useReadyPanes(): ReadonlySet<PaneId> {
  return useSyncExternalStore(tracker.subscribe, tracker.get);
}

/** The user looked at the pane. */
export function ackReady(id: PaneId): void {
  tracker.ack(id);
}

export function ackAllReady(): void {
  tracker.ackAll();
}
