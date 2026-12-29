// The arithmetic of pairing two Macs (P20): numeric comparison, as in Bluetooth. Each side adds a random nonce to what
// the six digits are made of, and the Mac that asked reveals its nonce only after the other one has committed to its
// own. So somebody in the middle, who has to run one exchange with each Mac, has fixed every input of theirs before
// they can know either code: the two codes agree once in a million tries, whatever they do. They do learn a code before
// the people compare it, so pairing.ts makes sure that each try costs a tap.
import {
  createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync,
  randomBytes, timingSafeEqual,
} from 'node:crypto';
import type { LinkSecret } from './types';

const DOMAIN = 'claudetrol-pair-1';
export const KEY_BYTES = 32;
export const NONCE_BYTES = 32;
/** DER of an X25519 public key, up to the 32 bytes of the key itself. */
const SPKI = Buffer.from('302a300506032b656e032100', 'hex');
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** SHA-256 over parts of any length: each is preceded by its own, so that no text can pass for its neighbour's. */
function digest(use: string, ...parts: (Buffer | string)[]): Buffer {
  const h = createHash('sha256');
  for (const p of [DOMAIN, use, ...parts]) {
    const b = Buffer.from(p as string);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(b.length);
    h.update(len).update(b);
  }
  return h.digest();
}

export interface KeyPair {
  publicKey: Buffer;
  /** Throws for a key that isn't one, or that makes the shared secret zero. */
  shared(theirs: Buffer): Buffer;
}

export function newKeyPair(): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('x25519', {
    publicKeyEncoding: { type: 'spki', format: 'der' }, privateKeyEncoding: { type: 'pkcs8', format: 'der' },
  });
  return {
    publicKey: publicKey.subarray(SPKI.length),
    shared(theirs) {
      if (theirs.length !== KEY_BYTES) throw new Error('bad key');
      const secret = diffieHellman({
        privateKey: createPrivateKey({ key: privateKey, type: 'pkcs8', format: 'der' }),
        publicKey: createPublicKey({ key: Buffer.concat([SPKI, theirs]), type: 'spki', format: 'der' }),
      });
      if (secret.every((b) => b === 0)) throw new Error('bad key');
      return secret;
    },
  };
}

/** What the asked Mac (b) sends before it sees the other's nonce. */
export function commitment(b: { publicKey: Buffer; nonce: Buffer }, aPublicKey: Buffer): Buffer {
  return digest('commit', b.publicKey, aPublicKey, b.nonce);
}

export const same = (a: Buffer, b: Buffer): boolean => a.length === b.length && timingSafeEqual(a, b);

/** One Mac's part of the exchange. `name` exactly as it was sent. */
export interface Party { name: string; publicKey: Buffer; nonce: Buffer }

export interface Session {
  /** Six digits. */
  code: string;
  link: LinkSecret;
  /** For the other Mac. Bound to this exchange and this direction. */
  seal(value: object): string;
  /** Undefined for anything the other Mac didn't seal in this exchange. */
  open(box: unknown): Record<string, unknown> | undefined;
}

/** `a` asked, `b` was asked; `shared` is the X25519 result. */
export function session(a: Party, b: Party, shared: Buffer, iAm: 'a' | 'b'): Session {
  const parts = [a.publicKey, b.publicKey, a.nonce, b.nonce, a.name, b.name];
  const transcript = digest('transcript', ...parts);
  const derive = (use: string, bytes: number): Buffer => Buffer.from(hkdfSync('sha256', shared, transcript, `${DOMAIN} ${use}`, bytes));
  const fromA = derive('a to b', 32);
  const fromB = derive('b to a', 32);
  const [mine, theirs] = iAm === 'a' ? [fromA, fromB] : [fromB, fromA];
  return {
    code: String(digest('code', ...parts).readBigUInt64BE() % 1_000_000n).padStart(6, '0'),
    link: { id: derive('link id', 16).toString('hex'), key: derive('link key', 32).toString('hex') },
    seal(value) {
      const iv = randomBytes(IV_BYTES);
      const c = createCipheriv('aes-256-gcm', mine, iv);
      return Buffer.concat([iv, c.update(JSON.stringify(value), 'utf8'), c.final(), c.getAuthTag()]).toString('base64url');
    },
    open(box) {
      if (typeof box !== 'string') return undefined;
      const b = Buffer.from(box, 'base64url');
      if (b.length < IV_BYTES + TAG_BYTES) return undefined;
      try {
        const d = createDecipheriv('aes-256-gcm', theirs, b.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES });
        d.setAuthTag(b.subarray(-TAG_BYTES));
        const v: unknown = JSON.parse(Buffer.concat([d.update(b.subarray(IV_BYTES, -TAG_BYTES)), d.final()]).toString('utf8'));
        return typeof v === 'object' && v !== null ? v as Record<string, unknown> : undefined;
      } catch {
        return undefined;
      }
    },
  };
}
