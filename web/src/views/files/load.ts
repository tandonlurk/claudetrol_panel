// P16: what the file list may show while the next answer is on its way.

export type Load<T> =
  | { state: 'loading' }
  | { state: 'ready'; for: string; data: T }
  | { state: 'failed'; for: string; error: string };

/** What is on screen: a folder, or the results of a search. */
export const target = (path: string, query: string): string => (query ? `?${query}` : `/${path}`);

/**
 * The last answer, if it still belongs on screen. An answer for another folder, or a folder's while
 * searching, counts as still loading; the results of a shorter or longer search stay until the next ones.
 */
export function current<T>(load: Load<T>, want: string): Load<T> {
  if (load.state === 'loading' || load.for === want) return load;
  if (load.state === 'ready' && load.for.startsWith('?') && want.startsWith('?')) return load;
  return { state: 'loading' };
}
