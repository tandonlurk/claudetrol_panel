// P16: the only gate between a requested path and the disk. Paths are relative to the home folder. Hidden
// files, ~/Library and files that usually hold keys or passwords are out, whichever way they are reached.
import { constants } from 'node:fs';
import { open, realpath, stat, type FileHandle } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { FilesError } from './errors';

const SECRET_EXT = /\.(pem|p12|pfx|p8|ppk|kdbx?|jks|keystore|keychain(-db)?|ovpn|mobileprovision|1pux|1pif|agilekeychain|opvault|gpg|asc)$/;
const SECRET_NAME = [
  /^id_(rsa|dsa|ecdsa|ed25519)/,
  /\.env(\.|$)/, /^env\.(local|prod|production|dev|development|staging)$/,
  /^(.*[-_. ])?(credentials?|secrets?|passwords?|access[-_ ]?keys?|api[-_ ]?keys?|service[-_ ]?account|client[-_ ]?secret)([-_. ].*)?\.(json|ya?ml|toml|ini|cfg|conf|txt|csv|plist)$/,
  /^wallet\.dat$/,
];

/** True when this one name may be shown. `.key` files need a look inside too: see isPrivateKeyFile. */
export function nameAllowed(name: string): boolean {
  if (!name || name.startsWith('.') || /[\0-\x1f]/.test(name)) return false;
  const n = name.normalize('NFC').toLowerCase(); // macOS file systems ignore case, so the rules must too
  return !SECRET_EXT.test(n) && !SECRET_NAME.some((re) => re.test(n));
}

/** True when every part of a home-relative path may be shown. */
export function pathAllowed(rel: string): boolean {
  if (rel === '') return true;
  const parts = rel.split('/');
  if (parts[0]!.normalize('NFC').toLowerCase() === 'library') return false;
  return parts.every(nameAllowed);
}

/** `.key` is a private key or a Keynote deck. Decks are zip files (or folders); anything else counts as a key. */
async function isPrivateKeyFile(file: string, st: Stats): Promise<boolean> {
  if (!file.toLowerCase().endsWith('.key') || st.isDirectory()) return false;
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
    if (!pathAllowed(rel)) throw off();
    const base = await getRoot();
    const file = await realpath(path.join(base, rel));
    // A link may lead anywhere, so the place it leads to has to pass as well.
    const real = relativeTo(base, file);
    if (real === undefined || !pathAllowed(real)) throw off();
    const st = await stat(file);
    if (!st.isFile() && !st.isDirectory()) throw new FilesError('denied', 'not a regular file');
    if (await isPrivateKeyFile(file, st)) throw off();
    return { file, rel, st };
  }

  return {
    root,
    resolve,
    async open(rel) {
      const r = await resolve(rel);
      if (!r.st.isFile()) throw new FilesError('bad_request', 'not a file');
      // NOFOLLOW + the same inode: the file wasn't swapped for a link between the check and the open.
      const fh = await open(r.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const st = await fh.stat();
      if (!st.isFile() || st.ino !== r.st.ino || st.dev !== r.st.dev) {
        await fh.close();
        throw new FilesError('failed', 'the file changed while it was being opened');
      }
      return { fh, st };
    },
    relative: (abs) => relativeTo(root, path.resolve(abs)),
  };
}
