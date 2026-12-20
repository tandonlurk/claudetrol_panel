// P15: one PaneStore and one Actions over this Mac's panes plus every peer's. The rest of the server (ws.ts,
// http.ts) sees ordinary stores: a peer's pane `%3` is `air:%3` here and is told apart by its prefix.
import { EventEmitter } from 'node:events';
import type { HostInfo, Key, PaneInfo, SettableMode } from '@claudetrol/shared';
import type { PeerLink } from './peers';
import type {
  Actions, Capture, HookEvent, PaneId, PaneStore, ScreenSnapshot, SetModeResult,
} from './types';

const REMOTE_RE = /^([a-z0-9][a-z0-9_-]{0,31}):(%\d{1,10})$/;

/** `air:%3` -> ['air', '%3']; a local id -> undefined. */
export function splitPaneId(id: PaneId): { host: string; pane: PaneId } | undefined {
  const m = REMOTE_RE.exec(id);
  return m ? { host: m[1]!, pane: m[2]! } : undefined;
}

export interface CompositeStore extends PaneStore {
  /** The Macs behind the pane list, this one first. */
  getHosts(): HostInfo[];
}

export function createCompositeStore(opts: { local: PaneStore; localName: string; peers: PeerLink[] }): CompositeStore {
  const { local, localName } = opts;
  const peers = new Map(opts.peers.map((p) => [p.name, p]));
  const ee = new EventEmitter() as CompositeStore;
  const clients = new Map<string, { live: PaneId[]; preview: PaneId[] }>();

  const tag = (host: string, id: PaneId): PaneId => `${host}:${id}`;

  function panes(): PaneInfo[] {
    const out: PaneInfo[] = local.getPanes().slice(); // this Mac's panes carry no `host`: the hosts list says which Mac is local
    for (const peer of peers.values()) {
      for (const p of peer.getPanes()) out.push({ ...p, id: tag(peer.name, p.id), host: peer.name });
    }
    return out;
  }
  const emitPanes = (): void => { ee.emit('panes', panes()); };

  /** Tells each peer what the phones want from it: the union of their interest in that peer's panes. */
  function pushInterest(): void {
    for (const peer of peers.values()) {
      const live = new Set<PaneId>();
      const preview = new Set<PaneId>();
      for (const c of clients.values()) {
        for (const id of c.live) { const s = splitPaneId(id); if (s?.host === peer.name) live.add(s.pane); }
        for (const id of c.preview) { const s = splitPaneId(id); if (s?.host === peer.name) preview.add(s.pane); }
      }
      peer.setInterest([...live], [...preview].filter((id) => !live.has(id)));
    }
  }

  local.on('panes', emitPanes);
  local.on('screen', (s: ScreenSnapshot) => ee.emit('screen', s));
  local.on('event', (e) => ee.emit('event', e));
  for (const peer of peers.values()) {
    peer.on('panes', emitPanes);
    peer.on('status', emitPanes); // the pane list is the same, but `hosts` isn't
    peer.on('screen', (s: ScreenSnapshot) => ee.emit('screen', { ...s, pane: tag(peer.name, s.pane) }));
    peer.on('event', (e: { pane: PaneId }) => ee.emit('event', { ...e, pane: tag(peer.name, e.pane) }));
  }

  Object.assign(ee, {
    async start() {
      for (const peer of peers.values()) peer.start(); // they connect in the background; a down peer never delays startup
      await local.start();
    },
    stop() {
      for (const peer of peers.values()) peer.stop();
      local.stop();
    },
    getPanes: panes,
    getHosts(): HostInfo[] {
      return [
        { name: localName, local: true, status: 'online' },
        ...[...peers.values()].map((p): HostInfo => {
          const st = p.status();
          return { name: p.name, status: st.status, ...(st.error !== undefined ? { error: st.error } : {}) };
        }),
      ];
    },
    getScreen(id: PaneId): ScreenSnapshot | undefined {
      const r = splitPaneId(id);
      if (!r) return local.getScreen(id);
      const s = peers.get(r.host)?.getScreen(r.pane);
      return s ? { ...s, pane: id } : undefined;
    },
    setInterest(clientId: string, live: PaneId[], preview: PaneId[]) {
      clients.set(clientId, { live, preview });
      local.setInterest(clientId, live.filter((p) => !splitPaneId(p)), preview.filter((p) => !splitPaneId(p)));
      pushInterest();
    },
    removeClient(clientId: string) {
      clients.delete(clientId);
      local.removeClient(clientId);
      pushInterest();
    },
    async refresh(id: PaneId) {
      return splitPaneId(id) ? ee.getScreen(id) : local.refresh(id);
    },
    applyHook(ev: HookEvent) {
      local.applyHook(ev);
    },
    hasPane(id: PaneId) {
      const r = splitPaneId(id);
      if (!r) return local.hasPane(id);
      return peers.get(r.host)?.getPanes().some((p) => p.id === r.pane) ?? false;
    },
  });
  return ee;
}

export function createCompositeActions(local: Actions, peers: PeerLink[]): Actions {
  const byName = new Map(peers.map((p) => [p.name, p]));
  /** The peer and its own id for a remote pane; undefined for a local one. */
  function route(id: PaneId): { peer: PeerLink; pane: PaneId } | undefined {
    const r = splitPaneId(id);
    if (!r) return undefined;
    const peer = byName.get(r.host);
    if (!peer) throw new Error('unknown host');
    return { peer, pane: r.pane };
  }
  return {
    input(id: PaneId, text: string, submit: boolean) {
      const r = route(id);
      return r ? r.peer.input(r.pane, text, submit) : local.input(id, text, submit);
    },
    keys(id: PaneId, keys: Key[]) {
      const r = route(id);
      return r ? r.peer.keys(r.pane, keys) : local.keys(id, keys);
    },
    setMode(id: PaneId, mode: SettableMode): Promise<SetModeResult> {
      const r = route(id);
      return r ? r.peer.setMode(r.pane, mode) : local.setMode(id, mode);
    },
    history(id: PaneId, lines: number, wanted?: () => boolean): Promise<Capture> {
      const r = route(id);
      if (!r) return local.history(id, lines, wanted);
      if (wanted && !wanted()) return Promise.reject(new Error('cancelled'));
      return r.peer.history(r.pane, lines);
    },
  };
}
