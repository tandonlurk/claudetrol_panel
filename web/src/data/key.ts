// The second secret of a sign-in on this Mac itself (SECURITY-REVIEW F18). Cookies reach every port on a
// host; localStorage is per port, so what's here stays with this server. A sign-in through the tunnel or by
// the Mac's name or IP has no key, and nothing below then does anything. server/src/request.ts has the same names.

/** server/src/signin-client.js writes it too; web/test/key.test.ts fails if the names differ. */
const STORAGE_KEY = 'ct_key';
/** A key from the address bar, not yet shown to work. Per tab, and it survives a reload. */
const CANDIDATE_KEY = 'ct_key_new';
export const KEY_HEADER = 'x-claudetrol-key';
export const WS_PROTOCOL = 'claudetrol';
export const WS_KEY_PREFIX = 'claudetrol.key.';
/** What a key can look like. It goes into a header and a subprotocol name, so nothing else gets through. */
const KEY_RE = /^[A-Za-z0-9_-]{22,64}$/;

/** A key that storage wouldn't take (blocked, full): kept for as long as the page lives. */
let unsaved: string | undefined;
/** The candidate, for when sessionStorage is blocked too. */
let pending: string | undefined;

/** Stored text, or a fragment, can be anything. */
const usable = (key: string | undefined): string | undefined => (key !== undefined && KEY_RE.test(key) ? key : undefined);

function stored(): string | undefined {
  try {
    return localStorage.getItem(STORAGE_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

/** Read on every use, so a tab picks up the key of a newer sign-in made in another one. */
export function currentKey(): string | undefined {
  return usable(unsaved ?? stored());
}

/** After sign-out or a 401. Only the key that was refused: another tab may have signed in since. */
export function forgetKey(refused: string | undefined): void {
  if (refused === undefined) return;
  if (unsaved === refused) unsaved = undefined;
  try {
    if (stored() === refused) localStorage.removeItem(STORAGE_KEY);
  } catch { /* storage blocked: nothing was saved */ }
}

/**
 * Move `#k=…` from the address bar into a candidate. The session check calls it before it sends anything. Not
 * saved yet: any page can send the browser to `/#k=junk`, which mustn't replace a key that works.
 */
export function takeKey(): void {
  if (!location.hash.startsWith('#k=')) return;
  const key = usable(location.hash.slice(3));
  // Out of the address bar (and so out of bookmarks and screenshots) even if it's no good.
  history.replaceState(history.state, '', location.pathname + location.search);
  if (key === undefined) return;
  pending = key;
  try {
    sessionStorage.setItem(CANDIDATE_KEY, key);
  } catch { /* blocked: a reload before the check answers loses it */ }
}

export function candidateKey(): string | undefined {
  if (pending !== undefined) return pending;
  try {
    return usable(sessionStorage.getItem(CANDIDATE_KEY) ?? undefined);
  } catch {
    return undefined;
  }
}

/** The server has answered for a candidate: save it if it worked, and either way stop holding it. */
export function settleCandidate(key: string, works: boolean): void {
  if (pending === key) pending = undefined;
  try {
    if (sessionStorage.getItem(CANDIDATE_KEY) === key) sessionStorage.removeItem(CANDIDATE_KEY);
  } catch { /* blocked: nothing was held there */ }
  if (!works) return;
  try {
    localStorage.setItem(STORAGE_KEY, key);
    unsaved = undefined;
  } catch {
    unsaved = key;
  }
}
