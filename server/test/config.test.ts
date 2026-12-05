import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  configDir, configDirPath, loadOrCreateSecret, removeRuntimeInfo, rotateSecret, writeRuntimeInfo,
} from '../src/config';

// SECURITY-REVIEW F13: secrets and runtime.json must never sit, even briefly, in a file with a looser mode.
describe('config files', () => {
  let root: string;
  let dir: string;
  const saved = process.env.CLAUDETROL_CONFIG_DIR;
  const mode = (f: string) => statSync(join(dir, f)).mode & 0o777;
  const files = () => readdirSync(dir).sort();

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ct-config-'));
    dir = join(root, 'config');
    process.env.CLAUDETROL_CONFIG_DIR = dir;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDETROL_CONFIG_DIR;
    else process.env.CLAUDETROL_CONFIG_DIR = saved;
    rmSync(root, { recursive: true, force: true });
  });

  it('configDirPath names the dir without creating it; configDir creates it 0700 (F21)', () => {
    expect(configDirPath()).toBe(dir);
    expect(existsSync(dir)).toBe(false);
    expect(configDir()).toBe(dir);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it('creates a missing secret with mode 0600 in a 0700 dir, and reads it back', () => {
    const v = loadOrCreateSecret('token');
    expect(v).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(join(dir, 'token'), 'utf8')).toBe(`${v}\n`);
    expect(mode('token')).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(loadOrCreateSecret('token')).toBe(v);
    expect(files()).toEqual(['token']);
  });

  it('replaces an invalid 0644 secret file with a new 0600 file, never writing the secret into the old one', () => {
    configDir();
    writeFileSync(join(dir, 'hook-secret'), 'not a secret\n', { mode: 0o644 });
    chmodSync(join(dir, 'hook-secret'), 0o644);
    linkSync(join(dir, 'hook-secret'), join(root, 'old-inode')); // watches the original 0644 file
    const v = loadOrCreateSecret('hook-secret');
    expect(v).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(join(dir, 'hook-secret'), 'utf8')).toBe(`${v}\n`);
    expect(mode('hook-secret')).toBe(0o600);
    expect(readFileSync(join(root, 'old-inode'), 'utf8')).toBe('not a secret\n');
    expect(statSync(join(root, 'old-inode')).mode & 0o777).toBe(0o644);
    expect(files()).toEqual(['hook-secret']);
  });

  it('tightens a valid secret file that is readable by others', () => {
    configDir();
    const v = 'ab'.repeat(32);
    writeFileSync(join(dir, 'token'), `${v}\n`, { mode: 0o644 });
    chmodSync(join(dir, 'token'), 0o644);
    expect(loadOrCreateSecret('token')).toBe(v);
    expect(mode('token')).toBe(0o600);
  });

  it('rotates by replacing the file atomically: a new 0600 file, the old one untouched', () => {
    const old = loadOrCreateSecret('token');
    chmodSync(join(dir, 'token'), 0o644);
    linkSync(join(dir, 'token'), join(root, 'old-inode'));
    const v = rotateSecret('token');
    expect(v).toMatch(/^[0-9a-f]{64}$/);
    expect(v).not.toBe(old);
    expect(readFileSync(join(dir, 'token'), 'utf8')).toBe(`${v}\n`);
    expect(mode('token')).toBe(0o600);
    expect(statSync(join(dir, 'token')).ino).not.toBe(statSync(join(root, 'old-inode')).ino);
    expect(readFileSync(join(root, 'old-inode'), 'utf8')).toBe(`${old}\n`);
    expect(loadOrCreateSecret('token')).toBe(v);
    expect(files()).toEqual(['token']);
  });

  it('rotate creates a missing secret too', () => {
    const v = rotateSecret('hook-secret');
    expect(readFileSync(join(dir, 'hook-secret'), 'utf8')).toBe(`${v}\n`);
    expect(mode('hook-secret')).toBe(0o600);
  });

  it('leaves no temp file behind when the write fails', () => {
    mkdirSync(join(configDir(), 'token')); // a directory where the secret should go: the rename fails
    writeFileSync(join(dir, 'token', 'x'), '');
    expect(() => rotateSecret('token')).toThrow();
    expect(files()).toEqual(['token']);
  });

  it('writes runtime.json as a fresh 0600 file even over a 0644 one, and removes only its own', () => {
    configDir();
    writeFileSync(join(dir, 'runtime.json'), '{}', { mode: 0o644 });
    chmodSync(join(dir, 'runtime.json'), 0o644);
    const info = { port: 7782, pid: 4242, startedAt: 1, tunnelUrl: 'https://x.trycloudflare.com' };
    writeRuntimeInfo(info);
    expect(JSON.parse(readFileSync(join(dir, 'runtime.json'), 'utf8'))).toEqual(info);
    expect(mode('runtime.json')).toBe(0o600);
    writeRuntimeInfo({ ...info, tunnelUrl: undefined });
    expect(mode('runtime.json')).toBe(0o600);
    expect(files()).toEqual(['runtime.json']);
    removeRuntimeInfo(1);
    expect(files()).toEqual(['runtime.json']);
    removeRuntimeInfo(4242);
    expect(files()).toEqual([]);
  });
});
