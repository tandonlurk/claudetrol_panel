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
  /** The Macs behind the pane list, this one first. Undefined with no peers: clients then see an ordinary server. */
  getHosts(): HostInfo[] | undefined;
  peer(name: string): PeerLink | undefined;
  /** Lists a Mac's panes from now on (P20), and starts its link if the store is running. Replaces one of that name. */
  addPeer(peer: PeerLink): void;
  /** Stops the link and drops its panes. */
  removePeer(name: string): void;
}

export function createCompositeStore(opts: { local: PaneStore; localName: string; peers: PeerLink[] }): CompositeStore {
  const { local, localName } = opts;
  const peers = new Map<string, PeerLink>();
  const unlisten = new Map<string, () => void>();
  let running = false;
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

  function add(peer: PeerLink): void {
    const onScreen = (s: ScreenSnapshot): void => { ee.emit('screen', { ...s, pane: tag(peer.name, s.pane) }); };
    const onEvent = (e: { pane: PaneId }): void => { ee.emit('event', { ...e, pane: tag(peer.name, e.pane) }); };
    peer.on('panes', emitPanes);
    peer.on('status', emitPanes); // the pane list is the same, but `hosts` isn't
    peer.on('screen', onScreen);
    peer.on('event', onEvent);
    peers.set(peer.name, peer);
    unlisten.set(peer.name, () => {
      peer.off('panes', emitPanes);
      peer.off('status', emitPanes);
      peer.off('screen', onScreen);
      peer.off('event', onEvent);
    });
  }
  /** True if there was one. */
  function remove(name: string): boolean {
    const peer = peers.get(name);
    if (!peer) return false;
    unlisten.get(name)!(); // before stop(), which has nothing to tell anyone any more
    unlisten.delete(name);
    peers.delete(name);
    peer.stop();
    return true;
  }
  for (const peer of opts.peers) add(peer);

  Object.assign(ee, {
    peer: (name: string) => peers.get(name),
    addPeer(peer: PeerLink) {
      remove(peer.name);
      add(peer);
      pushInterest(); // a phone may be looking at one of its panes already
      if (running) peer.start();
      emitPanes();
    },
    removePeer(name: string) {
      if (remove(name)) emitPanes();
    },
    async start() {
      running = true;
      for (const peer of peers.values()) peer.start(); // they connect in the background; a down peer never delays startup
      await local.start();
    },
    stop() {
      running = false;
      for (const peer of peers.values()) peer.stop();
      local.stop();
    },
    getPanes: panes,
    getHosts(): HostInfo[] | undefined {
      if (!peers.size) return undefined;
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

/** `lookup`: the composite store's `peer`, so that both know the same Macs. */
export function createCompositeActions(local: Actions, lookup: (name: string) => PeerLink | undefined): Actions {
  /** The peer and its own id for a remote pane; undefined for a local one. */
  function route(id: PaneId): { peer: PeerLink; pane: PaneId } | undefined {
    const r = splitPaneId(id);
    if (!r) return undefined;
    const peer = lookup(r.host);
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
    history(id: PaneId, lines: number, signal?: AbortSignal): Promise<Capture> {
      const r = route(id);
      return r ? r.peer.history(r.pane, lines, signal) : local.history(id, lines, signal);
    },
  };
}
