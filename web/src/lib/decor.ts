// Per-pane customization for the layout view (a symbol or icon, and a border style), kept in localStorage.
// Stored under the pane's tmux target ("0:1.3") with its pane id ("%5"), and shown only while both
// match (SECURITY-REVIEW F35): targets are renumbered and reused, so a target alone can move a symbol
// to another pane. Pane ids are never reused within one tmux server, but restart at %0 with a new one:
// after that, an entry comes back only if the pane at its target gets the same id again, which may
// be a different pane. The protocol has nothing that tells tmux servers apart.
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import type { PaneId, PaneInfo } from '@claudetrol/shared';

export const BORDER_STYLES = [
  'solid', 'dashed', 'dotted', 'double', 'neon', 'rainbow', 'ants', 'hazard', 'gold', 'pixel',
] as const;
export type BorderStyle = (typeof BORDER_STYLES)[number];

/**
 * An image for a square: an agent's logo ("agent:claude" | "agent:codex" | "agent:agy") or one of the
 * user's sticker files ("sticker:<file name>", from the memes folder).
 */
export type PaneIcon = string;

const ICON_RE = /^(?:agent:(?:claude|codex|agy)|sticker:[^/\\\u0000-\u001f]{1,200})$/;

export function isPaneIcon(v: unknown): v is PaneIcon {
  return typeof v === 'string' && ICON_RE.test(v);
}

export interface PaneDecor {
  symbol?: string;
  icon?: PaneIcon;
  border?: BorderStyle;
  /** The pane it was given to. Absent only in entries stored before F35; see adoptDecor. */
  pane?: PaneId;
}

export type DecorMap = Readonly<Record<string, PaneDecor>>;

const MAX_GRAPHEMES = 3;
const MAX_UNITS = 16;
const MAX_ENTRIES = 200;
const MAX_KEY = 100;
const PANE_ID = /^(?:[a-z0-9][a-z0-9_-]{0,31}:)?%\d{1,12}$/;

// Control characters, bidi controls (F38) and line/paragraph separators. ZWJ and variation selectors
// stay: emoji need them.
const DROP = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu;

export function graphemes(s: string): string[] {
  if (typeof Intl !== 'undefined' && 'Segmenter' in Intl) {
    return Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(s), (x) => x.segment);
  }
  return Array.from(s);
}

/** Trim, drop control and bidi characters, keep at most 3 graphemes and 16 UTF-16 units. */
export function sanitizeSymbol(input: unknown): string {
  if (typeof input !== 'string') return '';
  const parts = graphemes(input.replace(DROP, '').trim()).slice(0, MAX_GRAPHEMES);
  let out = parts.join('');
  while (out.length > MAX_UNITS) {
    parts.pop();
    out = parts.join('');
  }
  return out.trim();
}

export function isBorderStyle(v: unknown): v is BorderStyle {
  return typeof v === 'string' && (BORDER_STYLES as readonly string[]).includes(v);
}

/** One decor, or undefined when nothing is left of it. */
export function sanitizeDecor(raw: unknown): PaneDecor | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const symbol = sanitizeSymbol(r.symbol);
  const out: PaneDecor = {};
  if (symbol) out.symbol = symbol;
  if (isPaneIcon(r.icon)) out.icon = r.icon;
  if (isBorderStyle(r.border)) out.border = r.border;
  if (!out.symbol && !out.icon && !out.border) return undefined;
  if (typeof r.pane === 'string' && PANE_ID.test(r.pane)) out.pane = r.pane;
  return out;
}

/** Whatever came out of storage, reduced to a valid map. */
export function sanitizeDecorMap(raw: unknown): Record<string, PaneDecor> {
  const out: Record<string, PaneDecor> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  let n = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (n >= MAX_ENTRIES) break;
    if (!key || key.length > MAX_KEY || key === '__proto__') continue;
    const d = sanitizeDecor(value);
    if (d) {
      out[key] = d;
      n++;
    }
  }
  return out;
}

type DecorPane = Pick<PaneInfo, 'id' | 'target'> & { host?: string };

/** Where a pane's decor is stored. Panes on this Mac keep their plain target; a peer's are qualified by its name. */
export function decorKey(pane: DecorPane): string {
  return pane.host ? `${pane.host}|${pane.target}` : pane.target;
}

/** The decor to show on `pane`: the one stored for its target, if it was given to this pane. */
export function decorFor(map: DecorMap, pane: DecorPane): PaneDecor | undefined {
  const key = decorKey(pane);
  const d = Object.hasOwn(map, key) ? map[key] : undefined;
  return d?.pane === pane.id ? d : undefined;
}

/**
 * Binds each entry stored without a pane id to the pane now at its target, once. An entry whose
 * target has no pane yet waits for one. Returns `map` itself when there's nothing to bind.
 */
export function adoptDecor(map: DecorMap, panes: readonly DecorPane[]): DecorMap {
  let out: Record<string, PaneDecor> | undefined;
  for (const p of panes) {
    const key = decorKey(p);
    if (!Object.hasOwn(map, key) || map[key].pane) continue;
    out ??= { ...map };
    out[key] = { ...map[key], pane: p.id };
  }
  return out ?? map;
}

// ---------- storage ----------

const DECOR_KEY = 'ct.paneDecor';
const WINDOW_KEY = 'ct.layoutWindow';

function readItem(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeItem(key: string, value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Storage may be full, blocked or missing; the in-memory copy still works for this session.
  }
}

/** An in-memory cache over one localStorage key, shared by every hook user and other tabs. */
function createStore<T>(key: string, parse: (raw: string | null) => T, serialize: (v: T) => string | null) {
  let cache: T | undefined;
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((l) => l());
  const get = (): T => (cache ??= parse(readItem(key)));
  let attached = false;
  const onStorage = (e: StorageEvent) => {
    if (e.key !== null && e.key !== key) return;
    cache = parse(readItem(key));
    emit();
  };
  return {
    get,
    set(value: T) {
      cache = value;
      writeItem(key, serialize(value));
      emit();
    },
    subscribe(l: () => void) {
      listeners.add(l);
      if (!attached && typeof window !== 'undefined') {
        window.addEventListener('storage', onStorage);
        attached = true;
      }
      return () => {
        listeners.delete(l);
        if (!listeners.size && attached) {
          window.removeEventListener('storage', onStorage);
          attached = false;
        }
      };
    },
  };
}

function parseDecorMap(raw: string | null): DecorMap {
  if (!raw) return {};
  try {
    return sanitizeDecorMap(JSON.parse(raw));
  } catch {
    return {};
  }
}

const decorStore = createStore<DecorMap>(
  DECOR_KEY,
  parseDecorMap,
  (m) => JSON.stringify(m),
);

/** The decor map (read it with decorFor) and a setter; `undefined` removes the decor at a pane's target. */
export function usePaneDecor(): [DecorMap, (pane: DecorPane, decor: PaneDecor | undefined) => void] {
  const map = useSyncExternalStore(decorStore.subscribe, decorStore.get);
  const setDecor = useCallback((pane: DecorPane, decor: PaneDecor | undefined) => {
    const next: Record<string, PaneDecor> = { ...decorStore.get() };
    const clean = sanitizeDecor(decor);
    const key = decorKey(pane);
    if (clean) next[key] = { ...clean, pane: pane.id };
    else delete next[key];
    decorStore.set(sanitizeDecorMap(next));
  }, []);
  return [map, setDecor];
}

/** Runs adoptDecor on each pane list. App calls it, so old entries are bound at the first one. */
export function useAdoptDecor(panes: readonly DecorPane[]): void {
  const map = useSyncExternalStore(decorStore.subscribe, decorStore.get);
  useEffect(() => {
    const next = adoptDecor(map, panes);
    if (next !== map) decorStore.set(next);
  }, [map, panes]);
}

const windowStore = createStore<string | undefined>(
  WINDOW_KEY,
  (raw) => (raw && raw.length <= MAX_KEY ? raw : undefined),
  (v) => v ?? '',
);

/** The window shown in the layout view ("0:1"), remembered across visits. */
export function useLayoutWindow(): [string | undefined, (key: string) => void] {
  const key = useSyncExternalStore(windowStore.subscribe, windowStore.get);
  return [key, windowStore.set];
}
