// Bidi controls are invisible, but the browser applies them: they change the order in which the text
// around them is displayed (Trojan Source; SECURITY-REVIEW F28, F38). Programs set pane titles,
// directory and session names and terminal output, so none of it reaches the DOM with them.
import type { PaneInfo } from '@claudetrol/shared';

// Exactly U+061C, U+200E, U+200F, U+202A to U+202E and U+2066 to U+2069. ZWJ and variation selectors
// aren't among them, so emoji are unaffected.
const BIDI = /\p{Bidi_Control}/gu;

export function stripBidi(s: string): string {
  return s.replace(BIDI, '');
}

/** Each control spelled out ("<U+202E>"), so names that differ only by one stay different. */
export function showBidi(s: string): string {
  return s.replace(BIDI, (c) => `<U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}>`);
}

/**
 * A pane as received, made safe to display; the store applies it to every pane list. `session` and
 * `target` also group and key panes, so their controls are spelled out instead of dropped.
 */
export function cleanPane(pane: PaneInfo): PaneInfo {
  const claude = pane.claude;
  return {
    ...pane,
    session: showBidi(pane.session),
    target: showBidi(pane.target),
    title: stripBidi(pane.title),
    cwd: stripBidi(pane.cwd),
    command: stripBidi(pane.command),
    ...(claude?.alert ? { claude: { ...claude, alert: { ...claude.alert, text: stripBidi(claude.alert.text) } } } : {}),
  };
}
