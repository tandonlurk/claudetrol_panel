// A square's icon: an agent's logo or a sticker. Decorative; the square's button carries the label.
import type { JSX } from 'react';
import type { IconArt as Art } from '../../lib/icon';
import { Hero } from './art';

export function IconArt({ art }: { art: Art }): JSX.Element {
  return 'image' in art ? <img src={art.image} alt="" draggable={false} /> : <Hero id={art.builtin} sad={false} />;
}
