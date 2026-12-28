// P16: the only gate between a requested path and the disk. Paths are relative to the home folder. Hidden
// files, ~/Library and files that usually hold keys or passwords are out, whichever way they are reached.
import { constants } from 'node:fs';
import { open, readdir, realpath, stat, type FileHandle } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { FilesError } from './errors';

const SECRET_EXT = /\.(tfstate|kubeconfig|pem|p12|pfx|p8|ppk|kdbx?|jks|keystore|keychain(-db)?|ovpn|mobileprovision|1pux|1pif|agilekeychain|opvault|gpg|asc)$/;
// Every pattern here must run in linear time, since names come in with requests: no `.*` before or after a keyword.
const SECRET_NAME = [
  /^id_(rsa|dsa|ecdsa|ed25519)/,
  /\.env(\.|$)/, /^env\.(local|prod|production|dev|development|staging)$/,
  /^wallet\.dat$/,
  /^kubeconfig\.(ya?ml|conf|txt)$/,
  /(^|[-_. ])private[-_ ]?key\.(txt|json|ya?ml|ini|cfg|conf|der|pk8)$/,
  /(^|[-_. ])(recovery[-_ ]?(codes?|keys?)|backup[-_ ]?codes)([-_ ]*\d+)?\.(txt|md|pdf|csv|json|docx?|rtf|png|jpe?g)$/,
  // Documents: a looser match than this would refuse "Secret Santa.xlsx" or "passwords-explained.md".
  /(^|[-_. ])(passwords|credentials)([-_ ]*\d+)?\.(docx?|xlsx?|numbers|pages|rtf|od[ts])$/,
  /^(credentials?|secrets?|passwords?)\.(docx?|xlsx?|numbers|pages|rtf|od[ts]|md|pdf)$/,
];
/** Names without an extension, refused for files only: folders called this are common in code. */
const SECRET_BARE = [
  /^(credentials|kubeconfig)$/,
  /(^|[-_. ])private[-_ ]?key$/,
  /(^|[-_. ])(recovery[-_ ]?(codes?|keys?)|backup[-_ ]?codes)([-_ ]*\d+)?$/,
];
/** A config or data file is secret when one of these words stands anywhere before its extension. */
const CONFIG_EXT = /\.(json|ya?ml|toml|ini|cfg|conf|txt|csv|plist)$/;
const SECRET_WORD = /(^|[-_. ])(credentials?|secrets?|passwords?|access[-_ ]?keys?|api[-_ ]?keys?|service[-_ ]?account|client[-_ ]?secret)([-_. ]|$)/;
/** What a backup, a copy or an archive adds to a name. The file inside is the same secret. */
const COPY_SUFFIX = /(\.(bak|old|orig|save|copy|backup|tmp|prev|zip|gz|tgz|bz2|xz|7z|tar)\d*|\.\d+| - copy( \d+)?|[-_ ](bak|old|orig|backup|copy( \d+)?)| \(\d+\))$/;
/** What a second download or a duplicate puts before the extension: "name (1).txt", "name copy 2.txt". */
const COPY_MARK = /( \(\d+\)|( -)? copy( \d+)?)$/;
/** The longest name APFS can hold, in UTF-16 units. */
const MAX_NAME = 255;

/** A name without trailing dots, spaces, `~` and what `added` matches at its end. */
function original(n: string, added = COPY_SUFFIX): string {
  let end = n.length;
  for (;;) {
    while (end > 0 && ' .~'.includes(n[end - 1]!)) end--;
    // Only the tail is searched, so a long row of suffixes is not rescanned from the start each time.
    const suffix = added.exec(n.slice(Math.max(0, end - 24), end));
    if (!suffix) return n.slice(0, end);
    end -= suffix[0].length;
  }
}

/** The same without the copy mark in front of the extension. */
function unmarked(n: string): string {
  const dot = n.lastIndexOf('.');
  return dot < 0 ? n : original(n.slice(0, dot), COPY_MARK) + n.slice(dot);
}

function secretName(n: string, folder: boolean): boolean {
  if (SECRET_EXT.test(n) || SECRET_NAME.some((re) => re.test(n)) || (!folder && SECRET_BARE.some((re) => re.test(n)))) return true;
  const ext = CONFIG_EXT.exec(n);
  return ext !== null && SECRET_WORD.test(n.slice(0, ext.index));
}

/** True when this one name may be shown. `.key` files need a look inside too: see isPrivateKeyFile. */
export function nameAllowed(name: string, folder = false): boolean {
  if (!name || name.length > MAX_NAME || name.startsWith('.') || /[\0-\x1f]/.test(name)) return false;
  const n = name.normalize('NFC').toLowerCase(); // macOS file systems ignore case, so the rules must too
  const bare = original(n);
  return ![n, bare, unmarked(bare)].some((form) => secretName(form, folder));
}

/** True when every part of a home-relative path may be shown. Whether the last one is a file shows on disk: resolve checks. */
export function pathAllowed(rel: string): boolean {
  if (rel === '') return true;
  const parts = rel.split('/');
  return parts.every((p) => nameAllowed(p, true)) && parts[0]!.normalize('NFC').toLowerCase() !== 'library';
}

/** `.key` is a private key or a Keynote deck. Decks are zip files (or folders); anything else counts as a key. */
async function isPrivateKeyFile(file: string, st: Stats): Promise<boolean> {
  if (st.isDirectory() || !original(path.basename(file).toLowerCase()).endsWith('.key')) return false;
  let fh: FileHandle | undefined;
  try {
    fh = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
    const { buffer, bytesRead } = await fh.read(Buffer.alloc(4), 0, 4, 0);
    return bytesRead < 4 || buffer.toString('latin1') !== 'PK\x03\x04';
  } catch {
    return true;
  } finally {
    await fh?.close();
  }
}

/** macOS O_NOFOLLOW_ANY refuses a link anywhere in the path; elsewhere only the last part can be checked. */
const NOFOLLOW = process.platform === 'darwin' ? 0x20000000 : constants.O_NOFOLLOW;

const changed = (): FilesError => new FilesError('failed', 'the file changed while it was being opened');

/** Opens a resolved path, making sure it still leads to what was checked: same inode, no link on the way. */
async function openChecked({ file, st }: Resolved): Promise<{ fh: FileHandle; st: Stats }> {
  const fh = await open(file, constants.O_RDONLY | NOFOLLOW | constants.O_NONBLOCK).catch((err: NodeJS.ErrnoException) => {
    throw err.code === 'ELOOP' ? changed() : err;
  });
  const now = await fh.stat();
  if (now.ino !== st.ino || now.dev !== st.dev) {
    await fh.close();
    throw changed();
  }
  return { fh, st: now };
}

export interface Resolved {
  /** The real absolute path. */
  file: string;
  /** Its path as asked for, normalized. */
  rel: string;
  st: Stats;
}

export interface Scope {
  readonly root: string;
  /** The file or folder at a home-relative path. Throws FilesError when it's missing or off limits. */
  resolve(rel: string): Promise<Resolved>;
  /** Opens a file for reading; the checks hold for the file that was actually opened. */
  open(rel: string): Promise<{ fh: FileHandle; st: Stats }>;
  /** The names in a resolved folder, hidden ones included. */
  names(dir: Resolved): Promise<string[]>;
  /** Home-relative form of an absolute path under home; undefined when it's elsewhere. */
  relative(abs: string): string | undefined;
}

export function defaultRoot(): string {
  return process.env.CLAUDETROL_FILES_ROOT ? path.resolve(process.env.CLAUDETROL_FILES_ROOT) : homedir();
}

export function createScope(root = defaultRoot()): Scope {
  let realRoot: Promise<string> | undefined;
  const getRoot = (): Promise<string> => (realRoot ??= realpath(root));

  function relativeTo(base: string, abs: string): string | undefined {
    if (abs === base) return '';
    return abs.startsWith(base + path.sep) ? abs.slice(base.length + 1) : undefined;
  }

  async function resolve(raw: string): Promise<Resolved> {
    if (raw.length > 4096 || raw.includes('\0')) throw new FilesError('bad_request', 'bad path');
    const rel = raw.split('/').filter((p) => p !== '' && p !== '.').join('/');
    if (raw.startsWith('/') || rel.split('/').includes('..')) throw new FilesError('denied', 'only files in the home folder are shared');
    const off = () => new FilesError('denied', 'hidden and protected files are not shared');
    if (rel.split('/').some((p) => p.length > MAX_NAME)) throw new FilesError('bad_request', 'that name is too long');
    if (!pathAllowed(rel)) throw off();
    const base = await getRoot();
    const name = path.posix.basename(rel);
    const file = await realpath(path.join(base, rel)).catch(async (err: unknown) => {
      // Through a link, "not found" would tell that an excluded file isn't there: find where the parents lead.
      const parts = rel.split('/');
      for (let i = 1; i < parts.length; i++) {
        const parent = await realpath(path.join(base, ...parts.slice(0, i))).catch(() => undefined);
        if (parent === undefined) break;
        const at = relativeTo(base, parent);
        if (at === undefined || !pathAllowed(at)) throw off();
      }
      if (name && !nameAllowed(name)) throw off(); // the same answer as for a file of that name that is there
      throw err;
    });
    // A link may lead anywhere, so the place it leads to has to pass as well.
    const real = relativeTo(base, file);
    if (real === undefined || !pathAllowed(real)) throw off();
    const st = await stat(file);
    if (!st.isFile() && !st.isDirectory()) throw new FilesError('denied', 'not a regular file');
    if (await isPrivateKeyFile(file, st)) throw off();
    if (st.isFile() && !(nameAllowed(path.basename(file)) && (!name || nameAllowed(name)))) throw off();
    return { file, rel, st };
  }

  return {
    root,
    resolve,
    async open(rel) {
      const r = await resolve(rel);
      if (!r.st.isFile()) throw new FilesError('bad_request', 'not a file');
      const opened = await openChecked(r);
      if (!opened.st.isFile()) {
        await opened.fh.close();
        throw changed();
      }
      return opened;
    },
    async names(dir) {
      if (process.platform !== 'darwin') return readdir(dir.file);
      const { fh, st } = await openChecked(dir);
      try {
        // Listed by inode, so a link swapped in from here on changes nothing.
        return await readdir(`/.vol/${st.dev}/${st.ino}`).catch(async () => {
          // Not every volume can do that: list by path, then check that it is still the same folder.
          const names = await readdir(dir.file);
          await (await openChecked(dir)).fh.close();
          return names;
        });
      } finally {
        await fh.close();
      }
    },
    relative: (abs) => relativeTo(root, path.resolve(abs)),
  };
}
