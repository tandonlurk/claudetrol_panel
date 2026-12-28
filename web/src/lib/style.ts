// Party mode choices: which sprite and border each agent gets, and the radio station. Kept in localStorage.
import { useSyncExternalStore } from 'react';
import type { PaneInfo } from '@claudetrol/shared';
import { isBorderStyle, type BorderStyle } from './decor';

export const SLOTS = ['claude', 'codex', 'agy', 'other'] as const;
export type Slot = (typeof SLOTS)[number];
export const SLOT_LABELS: Record<Slot, string> = { claude: 'Claude', codex: 'Codex', agy: 'agy', other: 'Shells' };

/** Which choice a pane follows. */
export function slotOf(pane: Pick<PaneInfo, 'kind' | 'agent'>): Slot {
  if (pane.kind === 'claude') return 'claude';
  return pane.agent === 'codex' || pane.agent === 'agy' ? pane.agent : 'other';
}

export const BUILTIN_SPRITES = [
  { id: 'clawd', label: 'Clawd (poses by mood)' },
  { id: 'clawd-confused', label: 'Clawd, confused' },
  { id: 'clawd-balloon', label: 'Clawd with a balloon' },
  { id: 'prompt', label: 'Bouncing >_' },
  { id: 'cat', label: 'Cat' },
  { id: 'snack', label: 'Snack' },
  { id: 'can', label: 'Can' },
  { id: 'codexbot', label: 'Codex bot' },
  { id: 'agy-logo', label: 'agy logo' },
  { id: 'floaty', label: 'agy floaty' },
] as const;
export type SpriteId = (typeof BUILTIN_SPRITES)[number]['id'];

const DEFAULT_SPRITE: Record<Slot, SpriteId> = { claude: 'clawd', codex: 'codexbot', agy: 'agy-logo', other: 'can' };
const MIX: readonly SpriteId[] = ['cat', 'snack', 'can', 'codexbot', 'floaty'];
const SLOT_PREFIXES = ['claude', 'codex', 'agy', 'shell'];
const PREFIX: Record<Slot, string> = { claude: 'claude', codex: 'codex', agy: 'agy', other: 'shell' };

export type Sprite = { builtin: SpriteId } | { image: string };

export function fileName(url: string): string {
  const last = url.slice(url.lastIndexOf('/') + 1);
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

/**
 * `choice` is undefined (automatic), 'mix', a built-in id or one of the user's image URLs. Automatic:
 * the images named after the agent ("codex-dance.gif"), else the images named after nobody, else the
 * agent's built-in. A choice that no longer exists falls back to automatic.
 */
export function resolveSprite(choice: string | undefined, slot: Slot, images: readonly string[], seed: number): Sprite {
  const builtin = BUILTIN_SPRITES.find((s) => s.id === choice);
  if (builtin) return { builtin: builtin.id };
  if (choice === 'mix') return { builtin: MIX[seed % MIX.length]! };
  if (choice && images.includes(choice)) return { image: choice };
  const named = images.map((url) => ({ url, name: fileName(url).toLowerCase() }));
  let pool = named.filter((i) => i.name.startsWith(PREFIX[slot]));
  if (!pool.length) pool = named.filter((i) => !SLOT_PREFIXES.some((p) => i.name.startsWith(p)));
  return pool.length ? { image: pool[seed % pool.length]!.url } : { builtin: DEFAULT_SPRITE[slot] };
}

export interface PartyStyle {
  sprites: Partial<Record<Slot, string>>;
  borders: Partial<Record<Slot, BorderStyle>>;
  station?: string;
}

const KEY = 'ct.partyStyle';

/** Whatever came out of storage, reduced to a valid style. */
export function sanitizeStyle(raw: unknown): PartyStyle {
  const out: PartyStyle = { sprites: {}, borders: {} };
  if (!raw || typeof raw !== 'object') return out;
  const r = raw as { sprites?: Record<string, unknown>; borders?: Record<string, unknown>; station?: unknown };
  for (const slot of SLOTS) {
    const sprite = r.sprites?.[slot];
    if (typeof sprite === 'string' && sprite && sprite.length <= 1024) out.sprites[slot] = sprite;
    const border = r.borders?.[slot];
    if (isBorderStyle(border)) out.borders[slot] = border;
  }
  if (typeof r.station === 'string' && r.station.length <= 32) out.station = r.station;
  return out;
}

let cache: PartyStyle | undefined;
const listeners = new Set<() => void>();

function get(): PartyStyle {
  if (!cache) {
    try {
      cache = sanitizeStyle(JSON.parse(window.localStorage.getItem(KEY) ?? 'null'));
    } catch {
      cache = sanitizeStyle(null); // storage blocked or garbled
    }
  }
  return cache;
}

export function setPartyStyle(change: (style: PartyStyle) => PartyStyle): void {
  cache = sanitizeStyle(change(get()));
  try {
    window.localStorage.setItem(KEY, JSON.stringify(cache));
  } catch {
    // The choice still holds for this page load.
  }
  listeners.forEach((l) => l());
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};

export function usePartyStyle(): PartyStyle {
  return useSyncExternalStore(subscribe, get);
}
