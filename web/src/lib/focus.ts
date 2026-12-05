/** True when focus is on nothing in particular: the focused element was removed or disabled. */
export function isFocusLost(): boolean {
  const a = document.activeElement;
  return !a || a === document.body;
}
