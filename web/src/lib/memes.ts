// The user's images and sounds from the server (P12).
import { useEffect, useState } from 'react';
import { MEME_IMAGE_EXTENSIONS, MEME_SOUND_EXTENSIONS } from '@claudetrol/shared';
import { useConn } from '../data';

export interface Memes {
  /** Same-origin URLs, ready for <img src> / fetch. Empty in mock mode, on error, or with no files. */
  images: readonly string[];
  /** Images named sticker*: not party art; the edit mode offers them for a square. */
  stickers: readonly string[];
  sounds: readonly string[];
  /** Sound files named radio*: tracks for the radio instead of horns. */
  radio: readonly string[];
}

const NONE: Memes = { images: [], stickers: [], sounds: [], radio: [] };
const MAX_FILES = 200;

/** A GET /api/memes body as URLs. Anything that isn't a MemeList, or a plain file name, is dropped. */
export function parseMemeList(body: unknown): Memes {
  const b = body as { ok?: unknown; files?: unknown } | null;
  if (!b || typeof b !== 'object' || b.ok !== true || !Array.isArray(b.files)) return NONE;
  const images: string[] = [];
  const stickers: string[] = [];
  const sounds: string[] = [];
  const radio: string[] = [];
  for (const name of b.files.slice(0, MAX_FILES)) {
    if (typeof name !== 'string' || !name || name.length > 255 || name.startsWith('.') || /[/\\]/.test(name)) continue;
    const lower = name.toLowerCase();
    const list = MEME_IMAGE_EXTENSIONS.some((e) => lower.endsWith(e)) ? (lower.startsWith('sticker') ? stickers : images)
      : MEME_SOUND_EXTENSIONS.some((e) => lower.endsWith(e)) ? (lower.startsWith('radio') ? radio : sounds)
      : undefined;
    if (!list) continue;
    try {
      list.push(`/api/memes/${encodeURIComponent(name)}`);
    } catch {
      // A lone surrogate can't be encoded.
    }
  }
  return { images, stickers, sounds, radio };
}

async function fetchMemes(): Promise<Memes> {
  try {
    const res = await fetch('/api/memes', { credentials: 'same-origin' });
    return res.ok ? parseMemeList(await res.json()) : NONE;
  } catch {
    return NONE;
  }
}

// The last answer, so a remounted view doesn't flash the built-in art while it asks again.
let cache = NONE;

const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

export function useMemes(): Memes {
  const { status, mock } = useConn();
  const [memes, setMemes] = useState(() => cache);
  const open = status === 'open';
  useEffect(() => {
    if (!open || mock) return;
    let live = true;
    void fetchMemes().then((next) => {
      if (!same(next.images, cache.images) || !same(next.stickers, cache.stickers) || !same(next.sounds, cache.sounds) || !same(next.radio, cache.radio)) cache = next;
      if (live) setMemes(cache);
    });
    return () => {
      live = false;
    };
  }, [open, mock]);
  return memes;
}
