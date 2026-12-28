// What a square's icon shows (see PaneIcon in decor.ts): an agent's logo or one of the user's stickers.
import type { PaneIcon } from './decor';
import { fileName, type SpriteId } from './style';

export const AGENT_ICONS = ['agent:claude', 'agent:codex', 'agent:agy'] as const;
export const AGENT_ICON_LABELS: Record<(typeof AGENT_ICONS)[number], string> = {
  'agent:claude': 'Claude',
  'agent:codex': 'Codex',
  'agent:agy': 'agy',
};

const BUILTIN: Record<(typeof AGENT_ICONS)[number], SpriteId> = {
  'agent:claude': 'clawd',
  'agent:codex': 'codexbot',
  'agent:agy': 'agy-logo',
};

export type IconArt = { image: string } | { builtin: SpriteId };

/** The sticker's file name, or undefined when `icon` isn't a sticker. */
export function stickerName(icon: PaneIcon): string | undefined {
  return icon.startsWith('sticker:') ? icon.slice('sticker:'.length) : undefined;
}

/**
 * The art for `icon`. An agent's logo is the user's own `<agent>-logo*` image when there is one, else a
 * built-in drawing. A sticker whose file is gone shows nothing.
 */
export function resolveIcon(icon: PaneIcon | undefined, images: readonly string[], stickers: readonly string[]): IconArt | undefined {
  if (!icon) return undefined;
  const sticker = stickerName(icon);
  if (sticker !== undefined) {
    const url = stickers.find((u) => fileName(u) === sticker);
    return url ? { image: url } : undefined;
  }
  const agent = icon.slice('agent:'.length);
  const own = images.find((u) => fileName(u).toLowerCase().startsWith(`${agent}-logo`));
  if (own) return { image: own };
  return { builtin: BUILTIN[icon as (typeof AGENT_ICONS)[number]] ?? 'clawd' };
}
