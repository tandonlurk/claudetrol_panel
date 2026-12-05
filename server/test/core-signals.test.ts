// The server process and its terminal (SECURITY-REVIEW F19, F21): it never reads stdin, SIGUSR1 prints fresh
// sign-in links, and SIGHUP (the terminal closing) cleans up like SIGTERM. On macOS it runs in a pty, so its
// stdin is a terminal, as with `npm start &`. Isolated tmux server and config dir; never --tunnel.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const SOCKET = `ct-core-sig-${process.pid}`; // unique per run so parallel `npm test`s don't collide
const tmux = (...args: string[]) => execFileSync('tmux', ['-L', SOCKET, ...args], { encoding: 'utf8' });
// script(1) runs the server in a pty. Node's 'pipe' stdio is a socket, which script rejects, so cat turns it
// into a real pipe. Only macOS's script is known to work this way.
const PTY = process.platform === 'darwin' && existsSync('/usr/bin/script');

let port = 0;
let configDir = '';
let tmuxSocketPath = '';
let proc: ChildProcess | undefined;
let exited: Promise<number | null>;
let log = '';
let pid = 0; // the node process, from the printed `kill -USR1 <pid>` (tsx, its parent, relays only INT and TERM)

const output = () => log.replace(/\r/g, '');
const links = () => [...output().matchAll(/Open on this Mac: (\S+)/g)].map((m) => m[1]!);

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

async function waitFor<T>(fn: () => T | undefined, ms: number, what: string): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n--- server output ---\n${output()}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const alive = (p: number) => {
  try {
    process.kill(p, 0);
    return true;
  } catch {
    return false;
  }
};

beforeAll(async () => {
  try { execFileSync('tmux', ['-L', SOCKET, 'kill-server'], { stdio: 'ignore' }); } catch { /* not running */ }
  tmux('new-session', '-d', '-s', 'sig', '-x', '80', '-y', '24', 'bash --norc --noprofile');
  tmuxSocketPath = tmux('display-message', '-p', '#{socket_path}').trim(); // kill-server leaves the file
  configDir = mkdtempSync(join(tmpdir(), 'ct-sig-')); // short: the hook socket path must fit in 103 bytes
  port = await freePort();
  const cmd = [join(root, 'node_modules/.bin/tsx'), 'server/src/index.ts', '--socket', SOCKET, '--port', String(port)];
  const [file, args] = PTY ? ['sh', ['-c', 'cat | script -q /dev/null "$@"', 'sh', ...cmd]] : [cmd[0]!, cmd.slice(1)];
  proc = spawn(file, args, {
    cwd: root,
    env: { ...process.env, CLAUDETROL_CONFIG_DIR: configDir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  proc.stdout!.on('data', (d) => (log += d));
  proc.stderr!.on('data', (d) => (log += d));
  exited = new Promise((res) => proc!.on('exit', (code) => res(code)));
  pid = Number(await waitFor(() => /kill -USR1 (\d+)/.exec(output())?.[1], 20_000, 'the sign-in text'));
}, 30_000);

afterAll(async () => {
  if (pid > 0 && alive(pid)) process.kill(pid, 'SIGTERM'); // never pid 0: that's our own process group
  proc?.stdin?.end(); // lets cat, and so the sh wrapper, exit
  if (proc && proc.exitCode === null && proc.signalCode === null) {
    await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
  }
  try { tmux('kill-server'); } catch { /* already gone */ }
  if (tmuxSocketPath.endsWith(`/${SOCKET}`)) rmSync(tmuxSocketPath, { force: true });
  if (configDir) rmSync(configDir, { recursive: true, force: true });
});

describe(`server process and its terminal${PTY ? ' (in a pty)' : ''}`, () => {
  it('prints a one-time link for this Mac and the kill -USR1 command, never Enter (F19)', () => {
    expect(links()).toHaveLength(1);
    expect(links()[0]).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${port}/auth\\?code=[\\w-]+$`));
    expect(output()).toContain(`Each sign-in link works once and expires in 10 minutes. For fresh ones: kill -USR1 ${pid}`);
    expect(output()).not.toMatch(/\bEnter\b/);
    expect(JSON.parse(readFileSync(join(configDir, 'runtime.json'), 'utf8')).pid).toBe(pid);
  });

  it('the link signs in once, as a loopback session (F18)', async () => {
    const first = await fetch(links()[0]!, { redirect: 'manual' });
    expect(first.status).toBe(303);
    expect(first.headers.get('set-cookie')).toMatch(/Max-Age=43200/);
    expect((await fetch(links()[0]!, { redirect: 'manual' })).status).toBe(401);
  });

  it.skipIf(!PTY)('ignores keystrokes on its terminal: reading it would stop a background job (F19)', async () => {
    proc!.stdin!.write('\n');
    await new Promise((r) => setTimeout(r, 1000));
    expect(links()).toHaveLength(1);
    expect((await fetch(`http://127.0.0.1:${port}/healthz`)).ok).toBe(true);
  });

  it('prints a fresh, working link on SIGUSR1', async () => {
    process.kill(pid, 'SIGUSR1');
    await waitFor(() => (links().length === 2 ? true : undefined), 10_000, 'a second link');
    const [first, second] = links();
    expect(second).not.toBe(first);
    expect((await fetch(second!, { redirect: 'manual' })).status).toBe(303);
  });

  it('on SIGHUP (the terminal closing), exits 0 and removes runtime.json and the hook socket (F21; run last)', async () => {
    const runtimeFile = join(configDir, 'runtime.json');
    const sock = join(configDir, `hook-${SOCKET}.sock`);
    expect(existsSync(runtimeFile)).toBe(true);
    expect(existsSync(sock)).toBe(true);
    process.kill(pid, 'SIGHUP');
    await waitFor(() => (alive(pid) ? undefined : true), 10_000, 'the server to exit');
    proc!.stdin!.end();
    expect(await exited).toBe(0);
    expect(existsSync(runtimeFile)).toBe(false);
    expect(existsSync(sock)).toBe(false);
  });
});
