// This Mac's LocalSend identity: a self-signed certificate. Its SHA-256 is the fingerprint devices know it by.
import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { configDir, writePrivateFile } from '../../config';

export interface Identity { cert: string; key: string; fingerprint: string }

export const fingerprintOf = (cert: X509Certificate): string => cert.fingerprint256.replaceAll(':', '');

function parse(pem: string): Identity {
  const cert = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(pem)?.[0];
  const key = /-----BEGIN (?:RSA )?PRIVATE KEY-----[\s\S]+?-----END (?:RSA )?PRIVATE KEY-----/.exec(pem)?.[0];
  if (!cert || !key) throw new Error('localsend.pem is incomplete');
  return { cert: `${cert}\n`, key: `${key}\n`, fingerprint: fingerprintOf(new X509Certificate(cert)) };
}

/** `<config dir>/localsend.pem` (0600), made on first use: trust given to this Mac survives restarts. */
export async function loadIdentity(): Promise<Identity> {
  const file = join(configDir(), 'localsend.pem');
  try {
    return parse(readFileSync(file, 'utf8'));
  } catch { /* missing or damaged: make a new one */ }
  // The key goes to stdout, not to a file openssl would create with its own mode.
  const { stdout } = await promisify(execFile)('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '7300', '-subj', '/CN=LocalSend User',
    // Any extension makes it X.509 v3. macOS's openssl writes v1 without one, and LocalSend refuses v1.
    '-addext', 'subjectAltName=DNS:localsend',
    '-keyout', '/dev/stdout', '-out', '/dev/stdout',
  ], { env: { ...process.env, PATH: `/usr/bin:${process.env.PATH ?? ''}` } });
  const id = parse(stdout);
  writePrivateFile(file, id.cert + id.key);
  return id;
}
