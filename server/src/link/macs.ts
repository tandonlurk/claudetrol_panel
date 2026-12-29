// P20: the other Macs this one is linked to, while the server runs. Adding goes one way: `macs` are those whose panes
// are in this panel (peers.json `peers`), `viewers` those that show ours (`hubs`).
import type { DevicesRequest, LinkedMac, PairState, ViewingMac } from '@claudetrol/shared';
import type { CompositeStore } from '../composite';
import { PEER_NAME_RE, readPeers, removeHub, removePeer, saveHub, savePeer, type HubConfig, type PeerConfig } from '../config';
import { createPeerLink, type PeerLink } from '../peers';
import type { Auth } from '../types';
import { CLOCK_ERROR, linkUrl, usableAddress } from './messages';
import type { Address, LinkService, LinkServiceOptions, Paired, Pairing, PairingOptions } from './types';

/** Of each kind. Every one costs a socket or a beacon. */
const MAX_LINKS = 32;

/** The requests of P20, out of DevicesRequest. */
export type MacsRequest = Extract<DevicesRequest, { op: 'pair' | 'pairAdd' | 'removeMac' | 'removeViewer' }>;

export interface Macs {
  /** For http.ts and the tunnel. */
  readonly links: LinkService;
  /** What is in peers.json now, before the store starts. */
  readonly peers: PeerLink[];
  /** The store and the file service exist later than the peers do. */
  attach(to: { store: Pick<CompositeStore, 'addPeer' | 'removePeer'>; files?: { addPeer(p: PeerLink): void; removePeer(name: string): void } }): void;
  start(): Promise<void>;
  list(): { macs: LinkedMac[]; viewers: ViewingMac[]; pair?: PairState };
  /** Throws with a message for the user. */
  handle(req: MacsRequest): void | Promise<void>;
  onChange(listener: () => void): () => void;
  stop(): void;
}

export interface MacsOptions {
  /** What this Mac calls itself. */
  name: string;
  auth: Auth;
  /** A viewer's server has a socket open here. */
  online: (linkId: string) => boolean;
  createLinks: (o: LinkServiceOptions) => LinkService;
  createPairing: (o: PairingOptions) => Pairing;
  createPeer?: typeof createPeerLink;
  log?: (m: string) => void;
}

/** The other Mac's own name as a pane-id prefix nobody has yet: "Landon's Air" -> `landon-s-air`, then `landon-s-air-2`. */
export function peerNameFor(name: string, taken: ReadonlySet<string>): string {
  let base = '';
  for (const c of name.toLowerCase().slice(0, 64)) {
    if ((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c === '_') base += c;
    else if (base !== '' && !base.endsWith('-')) base += '-';
  }
  base = base.slice(0, 28);
  while (base.endsWith('-')) base = base.slice(0, -1);
  if (!PEER_NAME_RE.test(base)) base = 'mac';
  let out = base;
  for (let n = 2; taken.has(out); n++) out = `${base}-${n}`;
  return out;
}

export function createMacs(opts: MacsOptions): Macs {
  const { auth } = opts;
  const log = opts.log ?? ((m: string) => console.log(`[claudetrol] ${m}`));
  const makePeer = opts.createPeer ?? createPeerLink;
  const listeners = new Set<() => void>();
  const changed = (): void => { for (const l of [...listeners]) l(); };
  const peers = new Map<string, PeerLink>();
  let store: Parameters<Macs['attach']>[0]['store'] | undefined;
  let files: Parameters<Macs['attach']>[0]['files'];

  const saved = (): PeerConfig[] => readPeers().file.peers;
  const hubs = (): HubConfig[] => readPeers().file.hubs;
  const nameOf = (id: string): string | undefined => saved().find((p) => p.id === id)?.name;

  const links = opts.createLinks({
    onMoved: ({ id, role }) => {
      const name = role === 'peer' ? nameOf(id) : undefined;
      if (name !== undefined) peers.get(name)?.reconnect();
    },
    onRemoved: ({ id, role }) => {
      if (role === 'hub') return void dropViewer(id);
      const name = nameOf(id);
      if (name === undefined) return;
      log(`${name} took itself off this panel`);
      dropMac(name);
    },
    unreachable: () => [
      ...saved().filter((p) => p.id !== undefined && peers.get(p.name)?.status().status !== 'online').map((p) => p.id!),
      ...hubs().filter((h) => !opts.online(h.id)).map((h) => h.id),
    ],
    log,
  });

  function makeLink(name: string): PeerLink {
    const link = makePeer({ config: () => saved().find((p) => p.name === name), signIn: links.signIn });
    link.on('status', changed);
    peers.set(name, link);
    return link;
  }

  /** Forgets it here only. */
  function dropMac(name: string): void {
    removePeer(name);
    const link = peers.get(name);
    if (link) {
      peers.delete(name);
      files?.removePeer(name);
      store?.removePeer(name); // stops it
      link.off('status', changed);
    }
    changed();
  }

  function dropViewer(id: string): boolean {
    const known = removeHub(id);
    for (const s of auth.sessions()) if (s.link === id) auth.endPublic(s.publicId); // its sockets close with 4401
    changed();
    return known;
  }

  /** An address belongs to one Mac: a link to it from before this one is the same Mac, paired again. */
  const sameMac = (a: Address, l: { id?: string; url?: string }): boolean => l.id !== undefined && l.url === a.url;

  function onPaired({ role, id, key, name, address }: Paired): void {
    if (linkUrl(address.url) !== address.url) throw new Error('The other Mac sent an address that can’t be used. Update Claudetrol on both.');
    if (!usableAddress(address, Date.now())) throw new Error(CLOCK_ERROR); // else no later address would count
    if (role === 'added') {
      for (const old of hubs().filter((h) => sameMac(address, h))) dropViewer(old.id);
      if (hubs().length >= MAX_LINKS) throw new Error('Too many Macs show this one already. Remove one first.');
      saveHub({ id, key, name, ...address });
      log(`${name} may now see and type into this Mac's panes`);
      return changed();
    }
    const before = saved().find((p) => sameMac(address, p));
    if (before) dropMac(before.name);
    if (saved().length >= MAX_LINKS) throw new Error('This panel has too many Macs already. Remove one first.');
    const taken = new Set([opts.name.toLowerCase(), ...saved().map((p) => p.name), ...peers.keys()]);
    const local = peerNameFor(name, taken); // nothing is taken over from `before`: anyone can claim an address (F114)
    savePeer({ name: local, id, key, ...address });
    const link = makeLink(local);
    files?.addPeer(link);
    store?.addPeer(link); // starts it
    log(`added ${local}`);
    changed();
  }

  const pairing = opts.createPairing({ name: opts.name, address: () => links.address(), onPaired, log });
  pairing.onChange(changed);

  for (const p of saved()) if (p.name !== opts.name.toLowerCase()) makeLink(p.name);

  return {
    links,
    peers: [...peers.values()],
    attach(to) {
      store = to.store;
      files = to.files;
    },
    start: () => links.start(),
    list() {
      const pair = pairing.state();
      return {
        macs: [...peers.values()].map((p): LinkedMac => {
          const s = p.status();
          return { name: p.name, status: s.status, ...(s.error !== undefined ? { error: s.error } : {}) };
        }),
        viewers: hubs().map((h) => ({ id: h.id, name: h.name, online: opts.online(h.id) })),
        ...(pair ? { pair } : {}),
      };
    },
    handle(req) {
      switch (req.op) {
        case 'pair':
          if (req.act === 'open') return pairing.open();
          if (req.act === 'confirm') return pairing.confirm(req.code);
          return pairing[req.act]();
        case 'pairAdd': return pairing.add(req.mac);
        case 'removeMac': {
          const p = saved().find((x) => x.name === req.name);
          if (!p && !peers.has(req.name)) throw new Error('that Mac is no longer in this panel');
          dropMac(req.name);
          if (p?.id !== undefined && p.key !== undefined) void links.sendRemove({ id: p.id, key: p.key, url: p.url });
          return;
        }
        case 'removeViewer': {
          const h = hubs().find((x) => x.id === req.id);
          if (!h || !dropViewer(h.id)) throw new Error('that Mac no longer shows this one');
          void links.sendRemove({ id: h.id, key: h.key, ...(h.url ? { url: h.url } : {}) });
        }
      }
    },
    onChange(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    stop() {
      pairing.close();
      links.stop();
    },
  };
}
