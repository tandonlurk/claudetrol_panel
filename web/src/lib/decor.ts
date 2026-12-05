// Per-pane customization for the layout view (a symbol and a border style), kept in localStorage.
// Keyed by the pane's tmux target ("0:1.3"): it follows the Mac's layout across restarts, %N ids don't.
import { useCallback, useSyncExternalStore } from 'react';

export const BORDER_STYLES = ['solid', 'dashed', 'dotted', 'double'] as const;
export type BorderStyle = (typeof BORDER_STYLES)[number];

export interface PaneDecor {
  symbol?: string;
  border?: BorderStyle;
}

export type DecorMap = Readonly<Record<string, PaneDecor>>;

const MAX_GRAPHEMES = 3;
const MAX_UNITS = 16;
const MAX_ENTRIES = 200;
const MAX_KEY = 64;

// Control characters and line/paragraph separators. ZWJ and variation selectors (Cf/Mn) stay: emoji need them.
const DROP = /[\p{Cc}\u2028\u2029]/gu;

export function graphemes(s: string): string[] {
  if (typeof Intl !== 'undefined' && 'Segmenter' in Intl) {
    return Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(s), (x) => x.segment);
  }
  return Array.from(s);
}

/** Trim, drop control characters, keep at most 3 graphemes and 16 UTF-16 units. */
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
  if (isBorderStyle(r.border)) out.border = r.border;
  return out.symbol || out.border ? out : undefined;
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

/** The decor map and a setter; `undefined` removes a pane's decor. */
export function usePaneDecor(): [DecorMap, (target: string, decor: PaneDecor | undefined) => void] {
  const map = useSyncExternalStore(decorStore.subscribe, decorStore.get);
  const setDecor = useCallback((target: string, decor: PaneDecor | undefined) => {
    const next: Record<string, PaneDecor> = { ...decorStore.get() };
    const clean = sanitizeDecor(decor);
    if (clean) next[target] = clean;
    else delete next[target];
    decorStore.set(sanitizeDecorMap(next));
  }, []);
  return [map, setDecor];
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
