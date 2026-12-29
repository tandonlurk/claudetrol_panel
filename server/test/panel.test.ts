import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// Runs scripts/panel.mjs in a stand-in checkout with fake tools on PATH. The fake npm logs its arguments
// and fails the build, so a run stops there and never starts a server.
const SCRIPT = fileURLToPath(new URL('../../scripts/panel.mjs', import.meta.url));

let root: string;
let bin: string;
const npmLog = (): string[] => (existsSync(join(root, 'npm.log')) ? readFileSync(join(root, 'npm.log'), 'utf8').trim().split('\n') : []);

function tool(name: string, body = 'exit 0'): void {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
}
function lock(file: string, packages: Record<string, object>): void {
  writeFileSync(join(root, file), JSON.stringify({ packages }));
}
function panel(...args: string[]) {
  const r = spawnSync(process.execPath, [join(root, 'scripts', 'panel.mjs'), ...args], {
    encoding: 'utf8', input: '', env: { PATH: bin, CLAUDETROL_CONFIG_DIR: root },
  });
  return { status: r.status, out: r.stdout + r.stderr };
}
const freePort = (): Promise<{ port: number; close: () => void }> => new Promise((resolve) => {
  const s = createServer().listen(0, '127.0.0.1', () => resolve({ port: (s.address() as AddressInfo).port, close: () => s.close() }));
});
let port: string;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'ct-panel-'));
  bin = join(root, 'bin');
  for (const d of ['bin', 'scripts', 'node_modules']) mkdirSync(join(root, d));
  copyFileSync(SCRIPT, join(root, 'scripts', 'panel.mjs'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ engines: { node: '>=22.12' } }));
  lock('package-lock.json', {
    '': {}, 'node_modules/a': { version: '1.0.0' }, 'node_modules/a-win32': { version: '1.0.0', optional: true },
  });
  tool('npm', `echo "$*" >> "${join(root, 'npm.log')}"\n[ "$1" = ci ]`);
  tool('tmux');
  tool('cloudflared');
  const free = await freePort();
  free.close();
  port = String(free.port);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('npm run panel', () => {
  it('installs on a fresh clone, then builds, and stops when the build fails', () => {
    const r = panel('--port', port);
    expect(npmLog()[0]).toMatch(/^ci --include=dev/);
    expect(npmLog()[1]).toMatch(/build/);
    expect(r.status).toBe(1);
    expect(r.out).toContain('The build failed');
  });

  it('skips the install when node_modules matches, other platforms\' optional packages aside', () => {
    lock('node_modules/.package-lock.json', { 'node_modules/a': { version: '1.0.0' } });
    panel('--port', port);
    expect(npmLog()).toHaveLength(1);
    expect(npmLog()[0]).toMatch(/build/);
  });

  it('installs again when the lockfile moved on', () => {
    lock('node_modules/.package-lock.json', { 'node_modules/a': { version: '0.9.0' } });
    panel('--port', port);
    expect(npmLog()[0]).toMatch(/^ci /);
  });

  it('without a terminal to ask on, stops when tmux is missing and never runs brew install', () => {
    rmSync(join(bin, 'tmux'));
    tool('brew', `[ "$1" = --version ] || echo "$*" >> "${join(root, 'npm.log')}"`);
    const r = panel('--port', port);
    expect(r.status).toBe(1);
    expect(r.out).toContain('tmux is not installed');
    expect(npmLog()).toEqual([]);
  });

  it('carries on for this Mac only when cloudflared is missing, and doesn\'t mention it with --local', () => {
    rmSync(join(bin, 'cloudflared'));
    expect(panel('--port', port).out).toContain('this Mac only for now');
    expect(panel('--port', port, '--local').out).not.toContain('cloudflared');
    expect(npmLog().some((l) => l.includes('build'))).toBe(true);
  });

  it('says how to start a session when tmux has none, on the socket it was given', () => {
    expect(panel('--port', port).out).not.toContain('No tmux session');
    tool('tmux', '[ "$1" = -V ]');
    expect(panel('--port', port, '--socket', 'x').out).toContain('tmux -L x new -s work');
  });

  it('touches nothing when the port is taken, and names the server when it is Claudetrol', async () => {
    const busy = await freePort();
    try {
      expect(panel(`--port=${busy.port}`).out).toContain('used by another program');
      writeFileSync(join(root, 'runtime.json'), JSON.stringify({ port: busy.port, pid: 4242 }));
      const r = panel('--port', String(busy.port));
      expect(r.status).toBe(1);
      expect(r.out).toContain('kill -USR1 4242');
      expect(npmLog()).toEqual([]);
    } finally {
      busy.close();
    }
  });
});
