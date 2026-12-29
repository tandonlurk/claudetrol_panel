// P20/P21: what the parts of server/src/link agree on. Two Macs that were paired share an id and a 256-bit key. The
// Mac that shows the other's panes (the hub) has it in peers.json under `peers`, the other one under `hubs`.
import type { PairState } from '@claudetrol/shared';
import type { HubConfig } from '../config';

/** This Mac's public address, and since when (ms epoch). Of two addresses, the later one counts. */
export interface Address { url: string; at: number }

/** The two halves of a link. `id` only names it; `key` proves it, and never crosses the network. */
export interface LinkSecret { id: string; key: string }

/** Our own multicast group (administratively scoped: routers don't pass it on), for pairing and for P21's beacon. */
export const LINK_GROUP = '239.255.77.17';
export const LINK_PORT = 47717;

// ---------- pairing.ts ----------

export interface Paired extends LinkSecret {
  /** What the other Mac calls itself: cleaned text, at most 32 characters. */
  name: string;
  address: Address;
  /** `adding`: this Mac shows the other's panes. */
  role: 'adding' | 'added';
}

export interface PairingOptions {
  /** What to call this Mac on the other one's screen. */
  name: string;
  /** Undefined while there is no tunnel: pairing then says so instead of starting. */
  address: () => Address | undefined;
  /** Both people said yes. May throw: its message goes on the screen as the failure. */
  onPaired: (p: Paired) => void;
  log?: (m: string) => void;
}

export interface Pairing {
  /** Look for Macs that also have the screen open, and be found. Again after `done` or `failed`; else it prolongs. */
  open(): Promise<void>;
  /** Stops at any point. Tells the other Mac if one was involved. */
  close(): void;
  /** Ask the Mac found under this id. Throws if it isn't on the list or another attempt is running. */
  add(id: string): void;
  /** The person at this Mac says that `code`, the one they saw, matches (`adding`) or allows it (`added`). */
  confirm(code: string): void;
  /** The person at this Mac says no. Back to looking. */
  cancel(): void;
  /** Undefined while closed. */
  state(): PairState | undefined;
  onChange(listener: () => void): () => void;
}

// ---------- service.ts ----------

/** What http.ts does with a verified or refused `POST /auth/link`. */
export type LinkAnswer =
  /** Sign the caller in, then answer 200 with `proof(cookie)` as the body, so it knows that it's talking to us. */
  | { kind: 'signIn'; hub: HubConfig; proof: (cookie: string, key?: string) => object }
  | { kind: 'reply'; status: number; body: object; /** Counts against the caller's rate limit. */ failed?: boolean };

export interface LinkServiceOptions {
  /** Another Mac's address in peers.json was updated. */
  onMoved: (link: { id: string; role: 'peer' | 'hub' }) => void;
  /** The other Mac removed this link. */
  onRemoved: (link: { id: string; role: 'peer' | 'hub' }) => void;
  /** Links whose Mac can't be reached now: the beacon runs while there are any. */
  unreachable: () => string[];
  log?: (m: string) => void;
}

export interface LinkService {
  address(): Address | undefined;
  /** The tunnel is up at `url`, or down. A new address is sent to every linked Mac until each has it (P21). */
  setAddress(url: string | undefined): void;
  /** `body` as received, `host` from the Host header, already accepted by the host policy. */
  handle(body: string, host: string | undefined): LinkAnswer;
  /** peers.ts signs in with this instead of the token. Rejects with `refused: true` when trying again soon is no use. */
  signIn(peer: LinkSecret & { url: string }, signal: AbortSignal): Promise<{ cookie: string; key?: string }>;
  /** Tells the other Mac that the link is gone. Best effort, a few seconds at most, never rejects. */
  sendRemove(link: LinkSecret & { url?: string }): Promise<void>;
  /** Starts listening for beacons, and sends them while `unreachable()` isn't empty. */
  start(): Promise<void>;
  stop(): void;
}
