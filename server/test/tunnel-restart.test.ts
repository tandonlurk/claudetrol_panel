// The server process with --tunnel, restarting its cloudflared. The only cloudflared on its PATH is a fake
// script, so nothing is ever exposed. Isolated tmux server and config dir.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request, type IncomingHttpHeaders } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const SOCKET = `ct-tun-${process.pid}`;
const tmux = (...args: string[]) => execFileSync('tmux', ['-L', SOCKET, ...args], { encoding: 'utf8' });
// The server's PATH ends in these, for bash and friends. A real cloudflared there would make this unsafe.
const SYSTEM_PATH = ['/usr/bin', '/bin'];
const SAFE = SYSTEM_PATH.every((d) => !existsSync(join(d, 'cloudflared')));

let dir = '';
let configDir = '';
let pidFile = '';
let port = 0;
let tmuxSocketPath = '';
let proc: ChildProcess | undefined;
let exited: Promise<number | null>;
let log = '';

const host = (n: number) => `fake-${n}.trycloudflare.com`;
const spawned = (): number[] => (existsSync(pidFile) ? readFileSync(pidFile, 'utf8').trim().split('\n').map(Number) : []);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const runtime = () => JSON.parse(readFileSync(join(configDir, 'runtime.json'), 'utf8')) as { tunnelUrl?: string };
const link = (n: number) => new RegExp(`Phone link: https://${host(n).replaceAll('.', '\\.')}(/auth\\?code=[\\w-]+)`).exec(log)?.[1];

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => res(p));
    });
    s.on('error', rej);
  });
}

async function waitFor<T>(fn: () => T | undefined, what: string, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n--- server output ---\n${log}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** The button's POST for a `/auth?code=` link (F21), as cloudflared would forward it. */
function redeem(link: string, hostHeader: string): Promise<{ status: number; headers: IncomingHttpHeaders }> {
  const code = new URL(link, 'http://x').searchParams.get('code')!;
  return new Promise((res, rej) => {
    const headers = { host: hostHeader, 'x-claudetrol-signin': '1' };
    request({ host: '127.0.0.1', port, path: '/auth', method: 'POST', headers }, (r) => {
      r.resume();
      r.on('end', () => res({ status: r.statusCode!, headers: r.headers }));
    }).on('error', rej).end(code);
  });
}

/** A request as cloudflared would forward it: to loopback, naming the public host. */
function get(path: string, hostHeader: string, cookie?: string): Promise<{ status: number; headers: IncomingHttpHeaders }> {
  return new Promise((res, rej) => {
    const headers = { host: hostHeader, 'x-forwarded-proto': 'https', ...(cookie ? { cookie } : {}) };
    request({ host: '127.0.0.1', port, path, headers }, (r) => {
      r.resume();
      r.on('end', () => res({ status: r.statusCode!, headers: r.headers }));
    }).on('error', rej).end();
  });
}

describe.skipIf(!SAFE)('server with --tunnel when cloudflared exits', () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ct-tun-'));
    configDir = join(dir, 'config');
    pidFile = join(dir, 'pids');
    const bin = mkdtempSync(join(dir, 'bin-'));
    symlinkSync(execFileSync('sh', ['-c', 'command -v tmux'], { encoding: 'utf8' }).trim(), join(bin, 'tmux'));
    writeFileSync(join(bin, 'cloudflared'), `#!${process.execPath}
      const fs = require('node:fs');
      fs.appendFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n');
      const n = fs.readFileSync(${JSON.stringify(pidFile)}, 'utf8').trim().split('\\n').length;
      process.stderr.write('INF |  https://fake-' + n + '.trycloudflare.com  |\\n');
      // Like the real one, which drains for 30s after SIGTERM before it exits.
      process.on('SIGTERM', () => setTimeout(() => process.exit(0), 30_000));
      setInterval(() => {}, 1000);
    `);
    chmodSync(join(bin, 'cloudflared'), 0o755);

    tmux('new-session', '-d', '-s', 'tun', '-x', '80', '-y', '24', 'bash --norc --noprofile');
    tmuxSocketPath = tmux('display-message', '-p', '#{socket_path}').trim();
    port = await freePort();
    proc = spawn(process.execPath,
      [join(root, 'node_modules/.bin/tsx'), 'server/src/index.ts', '--socket', SOCKET, '--port', String(port), '--tunnel'], {
        cwd: root,
        env: { ...process.env, CLAUDETROL_CONFIG_DIR: configDir, PATH: [bin, ...SYSTEM_PATH].join(':') },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    proc.stdout!.on('data', (d) => (log += d));
    proc.stderr!.on('data', (d) => (log += d));
    exited = new Promise((res) => proc!.on('exit', (code) => res(code)));
  }, 30_000);

  afterAll(async () => {
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      proc.kill('SIGTERM');
      await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
    }
    for (const pid of spawned()) if (pid > 0 && alive(pid)) process.kill(pid, 'SIGKILL');
    try { tmux('kill-server'); } catch { /* already gone */ }
    if (tmuxSocketPath.endsWith(`/${SOCKET}`)) rmSync(tmuxSocketPath, { force: true });
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  let oldCookie = '';

  it('serves the first tunnel', async () => {
    const path = await waitFor(() => link(1), 'the first phone link');
    const signIn = await redeem(path, host(1));
    expect(signIn.status).toBe(200);
    oldCookie = signIn.headers['set-cookie']![0]!.split(';')[0]!;
    expect((await get('/api/session', host(1), oldCookie)).status).toBe(200);
    await waitFor(() => (runtime().tunnelUrl === `https://${host(1)}` ? true : undefined), 'runtime.json');
  });

  it('restarts cloudflared: new hostname and link, the dead hostname refused', async () => {
    process.kill(spawned()[0]!, 'SIGKILL');
    const path = await waitFor(() => link(2), 'the second phone link');
    expect(log).toContain('the tunnel is down');
    expect((await get('/healthz', host(1))).status).toBe(421);
    expect((await get('/api/session', host(1), oldCookie)).status).toBe(421);
    // The old session is bound to the old Host, so it gets nothing on the new one.
    expect((await get('/api/session', host(2), oldCookie)).status).toBe(401);
    const signIn = await redeem(path, host(2));
    expect(signIn.status).toBe(200);
    expect((await get('/api/session', host(2), signIn.headers['set-cookie']![0]!.split(';')[0]!)).status).toBe(200);
    expect(runtime().tunnelUrl).toBe(`https://${host(2)}`);
    expect(spawned()).toHaveLength(2);
  });

  it('on SIGTERM stops cloudflared before exiting, starts no other and removes runtime.json', async () => {
    proc!.kill('SIGTERM');
    expect(await exited).toBe(0);
    expect(spawned().filter(alive)).toEqual([]); // already gone: the server must not leave it behind
    await new Promise((r) => setTimeout(r, 2500)); // longer than the first restart delay
    expect(spawned()).toHaveLength(2);
    expect(existsSync(join(configDir, 'runtime.json'))).toBe(false);
  });
});
