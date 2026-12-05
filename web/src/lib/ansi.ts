// ANSI helpers for tmux `capture-pane -e -J` output. Pure; no DOM.
import { AnsiUp } from 'ansi_up';

// CSI (incl. SGR), OSC (BEL or ST terminated) and other two-byte escapes.
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[@-Z\\-_]/g;

export function stripAnsi(s: string): string {
  return s.indexOf('\x1b') === -1 ? s : s.replace(ANSI_RE, '');
}

// Horizontal rule glyphs: solid/heavy/double lines, half lines, and the dashed/dotted family
// Claude Code uses in diff and plan dialogs.
const RULE_CHARS = /^[─━═╌╍┄┅┈┉╴╶╸╺]+$/;
const DASHED_CHARS = /[╌╍┄┅┈┉]/g;

export type RuleStyle = 'solid' | 'dashed';

/** 'solid' / 'dashed' when the plain (ANSI-free) text is only rule glyphs, at least `min` of them. */
export function ruleStyle(plain: string, min = 8): RuleStyle | null {
  const t = plain.trim();
  if (t.length < min || !RULE_CHARS.test(t)) return null;
  const dashed = t.match(DASHED_CHARS)?.length ?? 0;
  return dashed * 2 > t.length ? 'dashed' : 'solid';
}

/** True when the plain text is only horizontal rule glyphs, at least `min` of them. */
export function isRuleText(plain: string, min = 8): boolean {
  return ruleStyle(plain, min) !== null;
}

/** A line whose visible text is only rule glyphs (8 or more), e.g. `────` or `╌╌╌╌`. */
export function isRuleLine(line: string, min = 8): boolean {
  return isRuleText(stripAnsi(line), min);
}

/** Claude Code's prompt box is drawn between plain `─` rules. */
export function isSolidDashRule(line: string, min = 8): boolean {
  const t = stripAnsi(line).trim();
  return t.length >= min && /^─+$/.test(t);
}

export function isBlankLine(line: string): boolean {
  return stripAnsi(line).trim() === '';
}

export type RenderedKind = 'text' | 'blank' | 'rule';

export interface RenderedLine {
  kind: RenderedKind;
  /** Escaped HTML from ansi_up (empty for rules). */
  html: string;
  /** Rules only: the line's foreground, as an ansi_up class or an inline CSS color. */
  ruleClass?: string;
  ruleColor?: string;
  /** Rules only: drawn from the dashed/dotted glyph family. */
  dashed?: boolean;
}

const CLASS_FG_RE = /class="[^"]*?\b(ansi-[a-z-]+-fg)\b/;

function ruleColorOf(html: string): Pick<RenderedLine, 'ruleClass' | 'ruleColor'> {
  // Only look at foreground colors; ansi_up writes `background-color:` separately.
  const style = /style="([^"]*)"/.exec(html)?.[1];
  if (style) {
    const fg = style.split(';').find((d) => d.startsWith('color:'));
    if (fg) return { ruleColor: fg.slice('color:'.length) };
  }
  const cls = CLASS_FG_RE.exec(html)?.[1];
  return cls ? { ruleClass: cls } : {};
}

const cache = new WeakMap<readonly string[], RenderedLine[]>();

/**
 * Converts a screen's lines to HTML. tmux carries SGR state across lines, so all lines of one
 * screen go through a single AnsiUp instance, in order, starting from a reset state.
 * Memoized per `lines` array (screens are immutable).
 */
export function renderAnsiLines(lines: readonly string[]): RenderedLine[] {
  const hit = cache.get(lines);
  if (hit) return hit;
  const au = new AnsiUp();
  au.use_classes = true; // 16-color palette as classes so the theme can tune them for dark bg
  au.escape_html = true;
  au.ansi_to_html('\x1b[0m');
  const out: RenderedLine[] = new Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const html = au.ansi_to_html(line);
    const plain = stripAnsi(line);
    const rule = ruleStyle(plain);
    if (rule) out[i] = { kind: 'rule', html: '', ...ruleColorOf(html), ...(rule === 'dashed' ? { dashed: true } : {}) };
    else if (plain.trim() === '') out[i] = { kind: 'blank', html };
    else out[i] = { kind: 'text', html };
  }
  cache.set(lines, out);
  return out;
}
