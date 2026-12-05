// ANSI helpers for the mock's fake terminal screens. Every line is self-contained (colors are
// reset before the line ends), like tmux `capture-pane -e` output.

export const C = {
  grey: 246,
  rule: 244,
  orange: 215,
  teal: 109,
  green: 114,
  red: 203,
  purple: 177,
  gold: 179,
  perm: 147,
  code: 153,
  select: 153,
  logo: 174,
} as const;

export const fg = (n: number, s: string): string => `\x1b[38;5;${n}m${s}\x1b[39m`;
export const grey = (s: string): string => fg(C.grey, s);
export const bold = (s: string): string => `\x1b[1m${s}\x1b[22m`;
export const dim = (s: string): string => `\x1b[2m${s}\x1b[22m`;
/** Basic 16-color foreground (31 red, 32 green, 33 yellow, 34 blue, 35 magenta, 36 cyan). */
export const sgr = (code: number, s: string): string => `\x1b[${code}m${s}\x1b[39m`;
export const bg = (n: number, s: string): string => `\x1b[48;5;${n}m${s}\x1b[49m`;

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
export const strip = (s: string): string => s.replace(ANSI_RE, '');
export const width = (s: string): number => [...strip(s)].length;
export const rowsOf = (line: string, cols: number): number => Math.max(1, Math.ceil(width(line) / cols));

/** The tail of `lines` that fits in `rows` terminal rows (long lines take several rows). */
export function fitRows(lines: readonly string[], rows: number, cols: number): string[] {
  let used = 0;
  let i = lines.length;
  while (i > 0) {
    const r = rowsOf(lines[i - 1], cols);
    if (used + r > rows) break;
    used += r;
    i--;
  }
  return lines.slice(i);
}

export function trimTrailingBlank(lines: string[]): string[] {
  let end = lines.length;
  while (end > 0 && strip(lines[end - 1]).trim() === '') end--;
  return end === lines.length ? lines : lines.slice(0, end);
}

const CODE_ON = `\x1b[38;5;${C.code}m`;
const CODE_OFF = '\x1b[39m';

/**
 * Word-wrap one paragraph to `avail` columns like Claude Code's renderer. `code` spans in backticks are
 * colored (the backticks are dropped). Returns lines without prefixes.
 */
export function wrapWords(text: string, avail: number): string[] {
  const out: string[] = [];
  let cur = '';
  let curW = 0;
  let code = false;
  let startCode = false;
  const flush = () => {
    out.push((startCode ? CODE_ON : '') + cur + (code ? CODE_OFF : ''));
    cur = '';
    curW = 0;
    startCode = code;
  };
  for (const word of text.split(' ')) {
    const w = [...word.replace(/`/g, '')].length;
    if (curW > 0 && curW + 1 + w > avail) flush();
    else if (curW > 0 || cur) { cur += ' '; curW += 1; }
    for (const ch of word) {
      if (ch === '`') { code = !code; cur += code ? CODE_ON : CODE_OFF; } else cur += ch;
    }
    curW += w;
  }
  if (cur || out.length === 0) flush();
  return out;
}

/** Hard-wrap by characters (prompt box input, shell lines). */
export function chunk(text: string, size: number): string[] {
  const chars = [...text];
  if (chars.length <= size) return [text];
  const out: string[] = [];
  for (let i = 0; i < chars.length; i += size) out.push(chars.slice(i, i + size).join(''));
  return out;
}

export const rand = (min: number, max: number): number => min + Math.random() * (max - min);
export const randInt = (min: number, max: number): number => Math.floor(rand(min, max + 1));
export const pick = <T>(xs: readonly T[]): T => xs[Math.floor(Math.random() * xs.length)];

export function clockTime(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
