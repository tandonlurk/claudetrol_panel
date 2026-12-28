// Pick each agent's sprite and border, and the radio station.
import type { JSX } from 'react';
import { BORDER_STYLES, type BorderStyle } from '../../lib/decor';
import type { Memes } from '../../lib/memes';
import { asStation, playRadio, STATIONS, useRadio } from '../../lib/radio';
import {
  BUILTIN_SPRITES, fileName, resolveSprite, setPartyStyle, SLOT_LABELS, SLOTS, usePartyStyle,
} from '../../lib/style';
import { Hero } from './art';

export function StylePanel({ memes, onDone }: { memes: Memes; onDone: () => void }): JSX.Element {
  const style = usePartyStyle();
  const radio = useRadio();
  const station = asStation(style.station, memes.radio.length > 0);

  return (
    <section className="lv-editor lv-style" aria-label="Party style">
      {SLOTS.map((slot) => {
        const choice = style.sprites[slot];
        const sprite = resolveSprite(choice, slot, memes.images, 0);
        const known = BUILTIN_SPRITES.some((s) => s.id === choice) || choice === 'mix' || memes.images.includes(choice ?? '');
        return (
          <div key={slot} className="lv-style-row">
            <span className="lv-style-name">{SLOT_LABELS[slot]}</span>
            <span className="lv-style-preview" aria-hidden>
              {'image' in sprite ? <img src={sprite.image} alt="" /> : <Hero id={sprite.builtin} sad={false} />}
            </span>
            <select
              aria-label={`${SLOT_LABELS[slot]} sprite`}
              value={known ? choice : ''}
              onChange={(e) => setPartyStyle((s) => ({ ...s, sprites: { ...s.sprites, [slot]: e.target.value } }))}
            >
              <option value="">Automatic</option>
              <option value="mix">Mix them up</option>
              {BUILTIN_SPRITES.map((s) => (
                <option key={s.id} value={s.id}>{s.label}</option>
              ))}
              {memes.images.map((url) => (
                <option key={url} value={url}>{fileName(url)}</option>
              ))}
            </select>
            <select
              aria-label={`${SLOT_LABELS[slot]} border`}
              value={style.borders[slot] ?? ''}
              onChange={(e) => setPartyStyle((s) => ({ ...s, borders: { ...s.borders, [slot]: e.target.value as BorderStyle } }))}
            >
              <option value="">Mood border</option>
              {BORDER_STYLES.map((b) => (
                <option key={b} value={b}>{b} border</option>
              ))}
            </select>
          </div>
        );
      })}
      <div className="lv-style-row">
        <span className="lv-style-name">Radio</span>
        <select
          aria-label="Radio station"
          value={station}
          onChange={(e) => {
            const next = asStation(e.target.value, memes.radio.length > 0);
            setPartyStyle((s) => ({ ...s, station: next }));
            if (radio) playRadio(next, memes.radio);
          }}
        >
          {STATIONS.map((s) => (
            <option key={s.id} value={s.id}>{s.label}</option>
          ))}
          {memes.radio.length > 0 && <option value="files">My tracks</option>}
        </select>
        <button type="button" className="lv-btn lv-btn--primary" onClick={onDone}>
          Done
        </button>
      </div>
    </section>
  );
}
