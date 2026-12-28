import type { PaneId } from '@claudetrol/shared';

/** Lets the snippet row put text into a pane's composer draft at the caret. One composer per pane is mounted. */
const inserters = new Map<PaneId, (text: string) => void>();

export function registerInserter(pane: PaneId, fn: (text: string) => void): () => void {
  inserters.set(pane, fn);
  return () => { if (inserters.get(pane) === fn) inserters.delete(pane); };
}

export function insertIntoComposer(pane: PaneId, text: string): void {
  inserters.get(pane)?.(text);
}

/** What `text` becomes with `ins` replacing the selection [start, end), and where the caret lands. */
export function spliceAt(text: string, start: number, end: number, ins: string): { text: string; caret: number } {
  const a = Math.max(0, Math.min(start, text.length));
  const b = Math.max(a, Math.min(end, text.length));
  return { text: text.slice(0, a) + ins + text.slice(b), caret: a + ins.length };
}
