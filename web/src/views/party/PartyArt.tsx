// What fills a square in party mode. Purely decorative: the square's button carries the label.
import { memo } from 'react';
import type { CSSProperties, JSX } from 'react';
import type { PaneId } from '@claudetrol/shared';
import type { Mood } from '../../lib/party';
import { resolveSprite, type Slot } from '../../lib/style';
import { Airhorn, Hero, Hitmarker, Shades } from './art';
import './party.css';

/** A small stable number per pane ("%5" → 5), so neighbouring squares look and move differently. */
export function paneSeed(id: PaneId): number {
  const digits = /\d+/.exec(id)?.[0];
  if (digits) return Number(digits);
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return h;
}

interface PartyArtProps {
  id: PaneId;
  mood: Mood;
  /** The pane's agent, what the user chose for it, and the user's images. */
  slot: Slot;
  choice: string | undefined;
  images: readonly string[];
  /** The user's stickers; they orbit instead of the built-in emoji when there are any. */
  stickers: readonly string[];
  /** The pane's directory, already shortened; empty for none. */
  path: string;
}

export const PartyArt = memo(function PartyArt({ id, mood, slot, choice, images, stickers, path }: PartyArtProps): JSX.Element {
  const seed = paneSeed(id);
  const sprite = resolveSprite(choice, slot, images, seed);
  // A negative delay starts each square at its own point in every loop.
  const style = { '--d': `${-((seed % 7) * 0.73).toFixed(2)}s`, '--dir': seed % 2 ? 'reverse' : 'normal' } as CSSProperties;
  const loud = mood === 'ready' || mood === 'needs';

  return (
    <span className="pty" data-mood={mood} style={style} aria-hidden>
      <span className="pty-bg" />
      {loud && <span className="pty-flash" />}

      {(mood === 'cooking' || mood === 'ready') && (
        <span className="pty-orbit">
          {stickers.length
            ? [0, 1, 2, 3].map((i) => (
                <i key={i}>
                  <img src={stickers[(seed + i) % stickers.length]} alt="" draggable={false} />
                </i>
              ))
            : ['🔥', mood === 'ready' ? '💯' : '✨', '🔥', mood === 'ready' ? '🏆' : '🌈'].map((g, i) => <i key={i}>{g}</i>)}
        </span>
      )}

      <span className="pty-drift">
        <span className="pty-bob">
          <span className="pty-hero">
            {'image' in sprite ? (
              <img src={sprite.image} alt="" draggable={false} />
            ) : (
              <Hero id={sprite.builtin} sad={mood === 'error'} mood={mood} />
            )}
            {mood === 'ready' && !('builtin' in sprite && sprite.builtin.startsWith('clawd')) && <Shades />}
          </span>
        </span>
      </span>

      {loud && (
        <>
          <span className="pty-horn pty-horn--l"><Airhorn /></span>
          <span className="pty-horn pty-horn--r"><Airhorn /></span>
        </>
      )}

      {mood === 'ready' && (
        <>
          <span className="pty-hit pty-hit--1"><Hitmarker /></span>
          <span className="pty-hit pty-hit--2"><Hitmarker /></span>
          <span className="pty-hit pty-hit--3"><Hitmarker /></span>
          <span className="pty-shout pty-shout--top">MOM GET THE CAMERA</span>
          <span className="pty-shout pty-shout--bottom">360 NOSCOPE</span>
        </>
      )}
      {mood === 'needs' && (
        <>
          <span className="pty-shout pty-shout--top">NEEDS YOU</span>
          <span className="pty-shout pty-shout--bottom">HELLOOO??</span>
        </>
      )}
      {mood === 'error' && (
        <>
          <span className="pty-shout pty-shout--top">BRUH</span>
          <span className="pty-shout pty-shout--bottom">womp womp</span>
        </>
      )}
      {mood === 'cooking' && <span className="pty-shout pty-shout--bottom">LET IT COOK</span>}
      {mood === 'chill' && (
        <span className="pty-zzz">
          <i>z</i>
          <i>z</i>
          <i>Z</i>
        </span>
      )}

      {path && <span className="pty-path">{path}</span>}
    </span>
  );
});
