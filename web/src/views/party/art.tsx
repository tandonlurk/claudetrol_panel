// Party mode's built-in art: original inline SVGs, so it works with an empty memes folder. The drawn
// heroes keep their eyes at the same spot (36,50 and 64,50) so one pair of shades fits them all.
import type { JSX } from 'react';
import type { SpriteId } from '../../lib/style';
import agyLogo from './agy-logo.png';

const INK = '#17121f';

function Face({ sad }: { sad: boolean }) {
  if (sad) {
    return (
      <g stroke={INK} strokeWidth="4" strokeLinecap="round" fill="none">
        <path d="M30 44l12 12M42 44l-12 12M58 44l12 12M70 44l-12 12" />
        <path d="M40 74q10-10 20 0" />
        <path className="pty-tear" d="M33 62q-6 10 0 11t0-11z" fill="#6cc8ff" stroke="none" />
        <path className="pty-tear pty-tear--2" d="M67 62q-6 10 0 11t0-11z" fill="#6cc8ff" stroke="none" />
      </g>
    );
  }
  return (
    <g>
      <ellipse cx="36" cy="50" rx="8" ry="9" fill="#fff" />
      <ellipse cx="64" cy="50" rx="8" ry="9" fill="#fff" />
      <circle cx="37" cy="51" r="4.5" fill={INK} />
      <circle cx="63" cy="51" r="4.5" fill={INK} />
      <path d="M41 66q4.5 6 9 0q4.5 6 9 0" stroke={INK} strokeWidth="3.5" strokeLinecap="round" fill="none" />
    </g>
  );
}

function Cat({ sad }: { sad: boolean }) {
  return (
    <svg viewBox="0 0 100 100" aria-hidden focusable="false">
      <path d="M13 46L16 8l27 20zM87 46L84 8L57 28z" fill="#ff9f43" stroke={INK} strokeWidth="3" strokeLinejoin="round" />
      <path d="M21 32l1-15l12 9zM79 32l-1-15l-12 9z" fill="#ff7aa8" />
      <ellipse cx="50" cy="57" rx="41" ry="36" fill="#ff9f43" stroke={INK} strokeWidth="3" />
      <path d="M42 23l3 12M50 21v13M58 23l-3 12" stroke="#d9701a" strokeWidth="4" strokeLinecap="round" />
      <path d="M4 58l20 3M5 71l20-4M96 58l-20 3M95 71l-20-4" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" />
      <Face sad={sad} />
    </svg>
  );
}

/** An anonymous orange snack. */
function Snack({ sad }: { sad: boolean }) {
  return (
    <svg viewBox="0 0 100 100" aria-hidden focusable="false">
      <path d="M50 5q5 0 8 6l37 70q4 10-7 11q-38 6-76 0q-11-1-7-11l37-70q3-6 8-6z" fill="#ffa62b" stroke={INK} strokeWidth="3" strokeLinejoin="round" />
      <g fill="#e0561b">
        <circle cx="50" cy="22" r="3" />
        <circle cx="25" cy="75" r="3.5" />
        <circle cx="75" cy="74" r="3" />
        <circle cx="50" cy="82" r="2.5" />
        <circle cx="62" cy="33" r="2" />
      </g>
      <Face sad={sad} />
    </svg>
  );
}

/** A very caffeinated, very unbranded lime can. */
function Can({ sad }: { sad: boolean }) {
  return (
    <svg viewBox="0 0 100 100" aria-hidden focusable="false">
      <rect x="18" y="10" width="64" height="86" rx="12" fill="#9dff2e" stroke={INK} strokeWidth="3" />
      <path d="M24 10h52l-4-7H28z" fill="#cfd6dd" stroke={INK} strokeWidth="3" strokeLinejoin="round" />
      <path d="M20 26h60M20 82h60" stroke="#1f8f4a" strokeWidth="5" />
      <path d="M56 29L42 39h9l-6 8l18-12h-9z" fill="#fff23d" stroke={INK} strokeWidth="1.5" />
      <Face sad={sad} />
    </svg>
  );
}

/** An original little terminal robot for Codex panes. */
function CodexBot({ sad }: { sad: boolean }) {
  return (
    <svg viewBox="0 0 100 100" aria-hidden focusable="false">
      <path d="M50 22V9" stroke={INK} strokeWidth="4" />
      <circle cx="50" cy="8" r="6" fill="#ff5ca8" stroke={INK} strokeWidth="3" />
      <rect x="3" y="46" width="12" height="22" rx="4" fill="#12b5a5" stroke={INK} strokeWidth="3" />
      <rect x="85" y="46" width="12" height="22" rx="4" fill="#12b5a5" stroke={INK} strokeWidth="3" />
      <rect x="11" y="22" width="78" height="70" rx="20" fill="#e9f4f2" stroke={INK} strokeWidth="3" />
      <rect x="21" y="33" width="58" height="46" rx="11" fill="#14333a" />
      <Face sad={sad} />
      <path d="M26 86h14M60 86h14" stroke="#12b5a5" strokeWidth="4" strokeLinecap="round" />
    </svg>
  );
}

/** An original anti-gravity jellyfish for agy panes. */
function Floaty({ sad }: { sad: boolean }) {
  return (
    <svg viewBox="0 0 100 100" aria-hidden focusable="false">
      <path d="M26 76q-6 10 2 19M42 80q6 9-1 18M58 80q-6 9 1 18M74 76q6 10-2 19" stroke="#8d6bff" strokeWidth="6" strokeLinecap="round" fill="none" />
      <path d="M10 62Q8 14 50 14t40 48q0 12-10 16q-6-6-12 0q-9 7-18 0q-9 7-18 0q-6-6-12 0q-10-4-10-16z" fill="#a98bff" stroke={INK} strokeWidth="3" strokeLinejoin="round" />
      <ellipse cx="33" cy="29" rx="11" ry="6" fill="#fff" opacity="0.45" transform="rotate(-28 33 29)" />
      <ellipse cx="50" cy="13" rx="27" ry="7" fill="none" stroke="#ffe45c" strokeWidth="4" />
      <Face sad={sad} />
    </svg>
  );
}

/** `stroke` outlines the shape only on its outside: the fill is painted over the inner edges. */
type Paint = { fill: string; stroke?: string; className?: string };

/** Pixel art from rows of characters: one path per paint, each row's runs merged, so it scales without seams. */
function Pixels({ rows, paints, size }: { rows: readonly string[]; paints: Record<string, Paint>; size: number }) {
  const d: Record<string, string> = {};
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length; ) {
      const c = row[x]!;
      let end = x + 1;
      while (row[end] === c) end++;
      if (paints[c]) d[c] = `${d[c] ?? ''}M${x * size} ${y * size}h${(end - x) * size}v${size}h${(x - end) * size}z`;
      x = end;
    }
  });
  return (
    <>
      {Object.entries(d).map(([c, path]) => (
        <path
          key={c}
          d={path}
          fill={paints[c]!.fill}
          stroke={paints[c]!.stroke}
          strokeWidth={paints[c]!.stroke ? 2.5 : undefined}
          paintOrder="stroke"
          className={paints[c]!.className}
        />
      ))}
    </>
  );
}

/** How Clawd poses. The plain sprite picks one by mood: balloon when done, confused when waiting, sad on error. */
type Pose = 'normal' | 'confused' | 'balloon' | 'sad';

// Clawd, Claude Code's mascot, on Anthropic's own pixel grid (the Clawd art in the Claude Code app):
// a 13-wide body with 1x2 eyes, arms two pixels out and four legs. Every pose ends at his feet, and
// rows above the body are headroom for a "?" or a balloon. To add art, draw another grid.
// '#' body, 'o' eyes that blink and glance, '@' other ink, 'w' white, 'q' question mark,
// 'r' balloon, 'h' its shine, 's' string; anything else is see-through.
const CLAWD: Record<Pose, readonly string[]> = {
  normal: [
    '..#############..',
    '..#############..',
    '..##o#######o##..',
    '..##o#######o##..',
    '#################',
    '#################',
    '..#############..',
    '..#############..',
    '..#.#.......#.#..',
    '..#.#.......#.#..',
  ],
  confused: [
    '.......qqq.......',
    '......q...q......',
    '.........q.......',
    '........q........',
    '.................',
    '........q........',
    '..#############..',
    '..##@@#####@@##..',
    '..#@w@@###@@w@#..',
    '..#@ww@###@ww@#..',
    '####@@#####@@####',
    '#################',
    '..#############..',
    '..#############..',
    '..#.#.......#.#..',
    '..#.#.......#.#..',
  ],
  balloon: [
    '..............rrr.',
    '.............rhrrr',
    '.............rrrrr',
    '.............rrrrr',
    '..............rrr.',
    '...............r..',
    '..#############s..',
    '..#############s..',
    '..##@#######@##s..',
    '..#@#@#####@#@#s..',
    '#################.',
    '#################.',
    '..#############...',
    '..#############...',
    '..#.#.......#.#...',
    '..#.#.......#.#...',
  ],
  sad: [
    '..#############..',
    '..#@#@#####@#@#..',
    '..##@#######@##..',
    '..#@#@#####@#@#..',
    '..#############..',
    '#################',
    '#################',
    '..#############..',
    '..#.#.......#.#..',
    '..#.#.......#.#..',
  ],
};

const CLAWD_INK = '#141414';
const CLAWD_PAINTS: Record<string, Paint> = {
  '#': { fill: '#d77757' },
  o: { fill: CLAWD_INK, className: 'pty-clawd-eyes' },
  '@': { fill: CLAWD_INK },
  w: { fill: '#fff' },
  q: { fill: '#fff', stroke: CLAWD_INK },
  r: { fill: '#ff5c8a' },
  h: { fill: '#ffd3df' },
  s: { fill: '#f3ede4' },
};
/** A pixel is 5 units; the body (columns 2-14) is centred, the feet sit on row 16 of 20. */
const PX = 5;

function Clawd({ sad, mood, pose }: { sad: boolean; mood?: string; pose?: Pose }) {
  const look: Pose = sad ? 'sad' : pose ?? (mood === 'ready' ? 'balloon' : mood === 'needs' ? 'confused' : 'normal');
  const rows = CLAWD[look];
  const top = (16 - rows.length) * PX;
  return (
    <svg viewBox="0 0 100 100" aria-hidden focusable="false" shapeRendering="crispEdges">
      <g transform={`translate(7.5 ${top + 4})`}>
        <Pixels rows={rows} paints={CLAWD_PAINTS} size={PX} />
        {look === 'sad' && (
          <>
            <rect className="pty-tear" x={4 * PX} y={4 * PX} width={PX} height={PX} fill="#6cc8ff" />
            <rect className="pty-tear pty-tear--2" x={12 * PX} y={4 * PX} width={PX} height={PX} fill="#6cc8ff" />
          </>
        )}
      </g>
    </svg>
  );
}

/** Google Antigravity's logo, from antigravity.google: agy's default. */
function AgyLogo() {
  return <img src={agyLogo} alt="" draggable={false} />;
}

/** The app's own icon, the one that bounced first. */
function Prompt() {
  return <img src="/icon.svg" alt="" draggable={false} />;
}

type HeroProps = { sad: boolean; mood?: string };
const HEROES: Record<SpriteId, (p: HeroProps) => JSX.Element> = {
  prompt: Prompt,
  clawd: Clawd,
  'clawd-confused': (p) => <Clawd {...p} pose="confused" />,
  'clawd-balloon': (p) => <Clawd {...p} pose="balloon" />,
  'agy-logo': AgyLogo,
  cat: Cat, snack: Snack, can: Can, codexbot: CodexBot, floaty: Floaty,
};

/** `mood` lets a hero with poses (Clawd) pick one; the others ignore it. */
export function Hero({ id, sad, mood }: { id: SpriteId; sad: boolean; mood?: string }): JSX.Element {
  const Art = HEROES[id];
  return <Art sad={sad} mood={mood} />;
}

/** Pixel shades. Deal with it. */
export function Shades(): JSX.Element {
  return (
    <svg className="pty-shades" viewBox="0 0 100 100" aria-hidden focusable="false">
      <path d="M14 42h72v7h-5v7h-5v5H58v-5h-4v-7h-8v7h-4v5H24v-5h-5v-7h-5z" fill="#000" />
      <path d="M27 46h5v5h-5zM32 51h5v5h-5zM63 46h5v5h-5zM68 51h5v5h-5z" fill="#fff" />
    </svg>
  );
}

export function Airhorn(): JSX.Element {
  return (
    <svg viewBox="0 0 100 100" aria-hidden focusable="false">
      <rect x="14" y="52" width="26" height="44" rx="5" fill="#ff3b3b" stroke={INK} strokeWidth="3" />
      <rect x="20" y="40" width="14" height="13" fill="#cfd6dd" stroke={INK} strokeWidth="3" />
      <path d="M32 38l36-20q8 18 0 36L32 48z" fill="#ffd426" stroke={INK} strokeWidth="3" strokeLinejoin="round" />
      <path d="M77 20l14-10M80 36h17M77 52l14 10" stroke="#fff" strokeWidth="5" strokeLinecap="round" />
    </svg>
  );
}

export function Hitmarker(): JSX.Element {
  return (
    <svg viewBox="0 0 40 40" aria-hidden focusable="false">
      <path d="M5 5l10 10M35 5L25 15M5 35l10-10M35 35L25 25" stroke="#000" strokeWidth="7" strokeLinecap="round" />
      <path d="M5 5l10 10M35 5L25 15M5 35l10-10M35 35L25 25" stroke="#fff" strokeWidth="3.5" strokeLinecap="round" />
    </svg>
  );
}
