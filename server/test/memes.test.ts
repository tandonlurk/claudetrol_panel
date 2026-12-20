import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAuth } from '../src/auth';
import { createServer, type ClaudetrolServer } from '../src/http';
import { defaultMemesDir, isMemeName, MAX_MEME_BYTES, MAX_MEME_FILES, scanMemes } from '../src/memes';
import type { Actions, PaneStore } from '../src/types';

const TOKEN = 'ab'.repeat(32);

let tmp: string;
let memesDir: string;

/** A sparse file of exactly `size` bytes. */
function sized(file: string, size: number): void {
  writeFileSync(file, '');
  truncateSync(file, size);
}

beforeAll(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'ct-memes-')));
  memesDir = join(tmp, 'memes');
  mkdirSync(join(memesDir, 'sub'), { recursive: true });
  mkdirSync(join(memesDir, 'folder.gif'));
  writeFileSync(join(memesDir, 'cat bob (1).gif'), 'GIF89a-cat');
  writeFileSync(join(memesDir, 'Horn.MP3'), 'ID3-horn');
  writeFileSync(join(memesDir, 'README.md'), 'readme');
  writeFileSync(join(memesDir, 'evil.svg'), '<svg><script/></svg>');
  writeFileSync(join(memesDir, '.hidden.png'), 'hidden');
  writeFileSync(join(memesDir, 'bad;name.png'), 'bad');
  writeFileSync(join(memesDir, 'sub', 'deep.png'), 'deep');
  sized(join(memesDir, 'max.png'), MAX_MEME_BYTES);
  sized(join(memesDir, 'toobig.png'), MAX_MEME_BYTES + 1);
  writeFileSync(join(tmp, 'outside.png'), 'TOP-SECRET');
  symlinkSync(join(tmp, 'outside.png'), join(memesDir, 'escape.png'));
  symlinkSync(join(memesDir, 'sub', 'deep.png'), join(memesDir, 'deeplink.png'));
  symlinkSync(join(memesDir, 'README.md'), join(memesDir, 'readme.png'));
  symlinkSync(join(memesDir, 'cat bob (1).gif'), join(memesDir, 'alias.gif'));
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

let srv: ClaudetrolServer;
let port: number;
let base: string;

async function start(dir: string): Promise<void> {
  srv = createServer({
    store: new EventEmitter() as PaneStore,
    actions: {} as Actions,
    auth: createAuth({ token: TOKEN }),
    hookSecret: 'cd'.repeat(32),
    parseHookRequest: () => ({ ok: false, status: 400, error: 'unused' }),
    staticDir: join(tmp, 'dist'),
    serverVersion: '9.9.9',
    memesDir: dir,
  });
  port = await srv.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${port}`;
}

beforeEach(() => start(memesDir));
afterEach(() => srv.close());

async function login(): Promise<{ cookie: string }> {
  const res = await fetch(`${base}/auth?token=${TOKEN}`, { redirect: 'manual' });
  return { cookie: res.headers.get('set-cookie')!.split(';')[0]! };
}

/** Raw request with an unnormalized path (fetch would normalize `..`). */
function raw(path: string, headers: Record<string, string>) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d: string) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode!, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('GET /api/memes (P12)', () => {
  it('lists only servable files, sorted', async () => {
    const res = await fetch(`${base}/api/memes`, { headers: await login() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, files: ['Horn.MP3', 'alias.gif', 'cat bob (1).gif', 'max.png'] });
  });

  it('closes the file when a download is aborted', async () => {
    writeFileSync(join(memesDir, 'big.png'), Buffer.alloc(10 * 1024 * 1024));
    try {
      const { cookie } = await login();
      const openFiles = () => readdirSync('/dev/fd').length;
      const before = openFiles();
      const abort = () => new Promise<void>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: '/api/memes/big.png', headers: { cookie } }, (res) => {
          res.once('data', () => {
            req.destroy();
            resolve();
          });
        });
        req.on('error', reject);
        req.end();
      });
      for (let i = 0; i < 30; i++) await abort();
      // A leak leaves one descriptor per abort; a little slack covers sockets still closing.
      await expect.poll(openFiles, { timeout: 5000 }).toBeLessThan(before + 10);
    } finally {
      rmSync(join(memesDir, 'big.png'));
    }
  });

  it('serves a file with its type, length and security headers', async () => {
    const headers = await login();
    const res = await fetch(`${base}/api/memes/${encodeURIComponent('cat bob (1).gif')}`, { headers });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/gif');
    expect(res.headers.get('content-length')).toBe('10');
    expect(res.headers.get('cache-control')).toBe('private, no-cache');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(await res.text()).toBe('GIF89a-cat');

    const head = await fetch(`${base}/api/memes/Horn.MP3`, { method: 'HEAD', headers });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-type')).toBe('audio/mpeg');
    expect(head.headers.get('content-length')).toBe('8');
  });

  it('answers 401 without a session, on the list and on a file', async () => {
    for (const path of ['/api/memes', '/api/memes/max.png', '/api/memes/missing.png']) {
      const res = await fetch(`${base}${path}`);
      expect(res.status).toBe(401);
      expect(await res.text()).not.toContain('max.png');
    }
  });

  it('counts wrong cookies toward the same rate limit as /api/session, and clears them', async () => {
    const headers = { cookie: 'ct_auth=wrong' };
    for (let i = 0; i < 10; i++) {
      const res = await fetch(`${base}/api/memes/max.png`, { headers });
      expect(res.status).toBe(401);
      expect(res.headers.get('set-cookie')).toContain('Max-Age=0');
    }
    expect((await fetch(`${base}/api/memes`, { headers })).status).toBe(429);
    expect((await fetch(`${base}/api/session`, { headers })).status).toBe(429);
    // A valid session is never limited.
    expect((await fetch(`${base}/api/memes`, { headers: await login() })).status).toBe(200);
  });

  it('refuses methods other than GET and HEAD', async () => {
    const res = await fetch(`${base}/api/memes`, { method: 'POST', headers: await login() });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('GET, HEAD');
  });

  it('cannot be walked out of the folder', async () => {
    const headers = await login();
    for (const path of [
      '/api/memes/..%2Foutside.png', '/api/memes/%2e%2e%2foutside.png', '/api/memes/..%5Coutside.png',
      `/api/memes/${encodeURIComponent(join(tmp, 'outside.png'))}`, '/api/memes/sub%2Fdeep.png',
      '/api/memes/sub/deep.png', '/api/memes/max.png%00.svg', '/api/memes/', '/api/memes/%2e%2e',
      '/api/memes/../../outside.png', '/api/memes/..%252Foutside.png',
    ]) {
      const res = await raw(path, headers);
      expect(res.body, path).not.toContain('TOP-SECRET');
      expect(res.body, path).not.toBe('deep');
      // A literal `..` segment is normalized away before routing and lands on the app's fallback page.
      if (path !== '/api/memes/../../outside.png') expect(res.status, path).toBe(404);
    }
    expect((await raw('/api/memes/%ZZ.png', headers)).status).toBe(400);
  });

  it('refuses symlinks that leave the folder or point at a disallowed file', async () => {
    const headers = await login();
    for (const name of ['escape.png', 'deeplink.png', 'readme.png']) {
      expect((await fetch(`${base}/api/memes/${name}`, { headers })).status, name).toBe(404);
    }
    expect((await fetch(`${base}/api/memes/alias.gif`, { headers })).status).toBe(200);
  });

  it('refuses disallowed names, extensions, folders and oversize files', async () => {
    const headers = await login();
    for (const name of ['evil.svg', 'README.md', '.hidden.png', 'bad;name.png', 'folder.gif', 'toobig.png']) {
      const res = await fetch(`${base}/api/memes/${encodeURIComponent(name)}`, { headers });
      expect(res.status, name).toBe(404);
    }
    const max = await fetch(`${base}/api/memes/max.png`, { method: 'HEAD', headers });
    expect(max.headers.get('content-length')).toBe(String(MAX_MEME_BYTES));
  });

  it('gives an empty list for a missing folder', async () => {
    await srv.close();
    await start(join(tmp, 'nope'));
    const res = await fetch(`${base}/api/memes`, { headers: await login() });
    expect(await res.json()).toEqual({ ok: true, files: [] });
  });
});

describe('meme folder', () => {
  it('stops at the file limit', async () => {
    const dir = join(tmp, 'many');
    mkdirSync(dir);
    for (let i = 0; i <= MAX_MEME_FILES; i++) writeFileSync(join(dir, `m${String(i).padStart(3, '0')}.png`), 'x');
    const scan = await scanMemes(dir);
    expect(scan.files).toHaveLength(MAX_MEME_FILES);
    expect(scan.skipped).toBe(1);
  });

  it('accepts decomposed accents, as macOS stores them', () => {
    expect(isMemeName('café.png')).toBe(true);
    expect(isMemeName('a..b.png')).toBe(false);
    expect(isMemeName('a\\b.png')).toBe(false);
  });

  it('defaults to <repo root>/memes unless CLAUDETROL_MEMES_DIR says otherwise', () => {
    const before = process.env.CLAUDETROL_MEMES_DIR;
    try {
      delete process.env.CLAUDETROL_MEMES_DIR;
      expect(defaultMemesDir()).toBe(join(import.meta.dirname, '../../memes'));
      process.env.CLAUDETROL_MEMES_DIR = tmp;
      expect(defaultMemesDir()).toBe(tmp);
    } finally {
      if (before === undefined) delete process.env.CLAUDETROL_MEMES_DIR;
      else process.env.CLAUDETROL_MEMES_DIR = before;
    }
  });
});
