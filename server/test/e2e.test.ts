// End-to-end: real server process + isolated tmux server (-L ct-e2e) + fake Claude TUI.
// Never touches the user's default tmux server or ~/.config/claudetrol.
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { PaneInfo, ServerMsg } from '@claudetrol/shared';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const SOCKET = `ct-e2e-${process.pid}`; // unique per run so parallel `npm test`s don't collide
const tmux = (...args: string[]) => execFileSync('tmux', ['-L', SOCKET, ...args], { encoding: 'utf8' });

let port = 0;
let base = '';
let configDir = '';
let server: ChildProcess | undefined;
let serverLog = '';
let cookie = '';
let key = '';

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

async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, ms = 10_000, what = 'condition'): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    try {
      const v = await fn();
      if (v !== undefined && v !== false) return v as T;
    } catch { /* retry */ }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n--- server log ---\n${serverLog}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

class Client {
  msgs: ServerMsg[] = [];
  private waiters: Array<{ pred: (m: ServerMsg) => boolean; res: (m: ServerMsg) => void }> = [];
  constructor(public ws: WebSocket) {
    ws.on('message', (data) => {
      const m = JSON.parse(String(data)) as ServerMsg;
      this.msgs.push(m);
      this.waiters = this.waiters.filter((w) => (w.pred(m) ? (w.res(m), false) : true));
    });
  }
  static connect(headers: Record<string, string>): Promise<Client> {
    return new Promise((res, rej) => {
      const protocols = key ? ['claudetrol', `claudetrol.key.${key}`] : [];
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, protocols, { headers });
      const c = new Client(ws);
      ws.once('open', () => res(c));
      ws.once('unexpected-response', (_req, r) => rej(new Error(`HTTP ${r.statusCode}`)));
      ws.once('error', rej);
    });
  }
  send(m: object) { this.ws.send(JSON.stringify(m)); }
  next<T extends ServerMsg>(pred: (m: ServerMsg) => boolean, ms = 10_000): Promise<T> {
    const found = this.msgs.find(pred);
    if (found) return Promise.resolve(found as T);
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('timed out waiting for message\n' + serverLog)), ms);
      this.waiters.push({ pred, res: (m) => { clearTimeout(t); res(m as T); } });
    });
  }
  /** Like next() but ignores already-received messages. */
  fresh<T extends ServerMsg>(pred: (m: ServerMsg) => boolean, ms = 10_000): Promise<T> {
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('timed out waiting for fresh message\n' + serverLog)), ms);
      this.waiters.push({ pred, res: (m) => { clearTimeout(t); res(m as T); } });
    });
  }
  close() { this.ws.close(); }
}

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
const screenText = (m: ServerMsg) => (m.t === 'screen' ? m.lines.map(stripAnsi).join('\n') : '');

let shellPane = '';
let claudePane = '';
let c: Client;
const origin = () => `http://127.0.0.1:${port}`;

beforeAll(async () => {
  try { execFileSync('tmux', ['-L', SOCKET, 'kill-server'], { stdio: 'ignore' }); } catch { /* not running */ }
  tmux('new-session', '-d', '-s', 'e2e', '-x', '100', '-y', '30', 'bash --norc --noprofile');
  tmux('split-window', '-t', 'e2e', `node ${join(here, 'e2e/fake-claude.mjs')}`);

  configDir = mkdtempSync(join(tmpdir(), 'claudetrol-e2e-'));
  port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(join(root, 'node_modules/.bin/tsx'), ['server/src/index.ts', '--socket', SOCKET, '--port', String(port)], {
    cwd: root,
    env: { ...process.env, CLAUDETROL_CONFIG_DIR: configDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout!.on('data', (d) => (serverLog += d));
  server.stderr!.on('data', (d) => (serverLog += d));
  await waitFor(async () => (await fetch(`${base}/healthz`)).ok || undefined, 20_000, 'server /healthz');
}, 30_000);

afterAll(() => {
  c?.close();
  server?.kill('SIGTERM');
  try { tmux('kill-server'); } catch { /* already gone */ }
  if (configDir) rmSync(configDir, { recursive: true, force: true });
});

describe('claudetrol e2e (isolated tmux)', () => {
  it('authenticates via /auth?token and serves /api/session', async () => {
    const token = readFileSync(join(configDir, 'token'), 'utf8').trim();
    const unauthed = await fetch(`${base}/api/session`);
    expect(unauthed.status).toBe(401);
    const r = await fetch(`${base}/auth?token=${token}`, { redirect: 'manual' });
    expect(r.status).toBe(303);
    cookie = (r.headers.get('set-cookie') ?? '').split(';')[0];
    key = /^\/#k=([\w-]+)$/.exec(r.headers.get('location') ?? '')![1]!; // loopback Host (F18)
    expect(cookie).toMatch(/^ct_auth=/);
    expect(cookie).not.toContain(token);
    const s = await fetch(`${base}/api/session`, { headers: { cookie, 'x-claudetrol-key': key } });
    expect(s.status).toBe(200);
  });

  it('rejects websocket upgrades without a cookie or from a foreign origin', async () => {
    await expect(Client.connect({ origin: origin() })).rejects.toThrow(/401/);
    await expect(Client.connect({ cookie, origin: 'https://evil.example' })).rejects.toThrow(/403/);
  });

  it('lists panes with kinds and the fake Claude mode', async () => {
    c = await Client.connect({ cookie, origin: origin() });
    const hello = await c.next<Extract<ServerMsg, { t: 'hello' }>>((m) => m.t === 'hello');
    const find = (panes: PaneInfo[]) => ({
      shell: panes.find((p) => p.kind === 'shell'),
      claude: panes.find((p) => p.kind === 'claude'),
    });
    let { shell, claude } = find(hello.panes);
    if (!shell || !claude?.claude || claude.claude.mode === 'unknown') {
      const m = await c.next<Extract<ServerMsg, { t: 'panes' }>>((m) => {
        if (m.t !== 'panes') return false;
        const f = find(m.panes);
        return !!f.shell && !!f.claude?.claude && f.claude.claude.mode !== 'unknown';
      });
      ({ shell, claude } = find(m.panes));
    }
    shellPane = shell!.id;
    claudePane = claude!.id;
    expect(claude!.title).toContain('Fake Claude');
    expect(claude!.claude!.mode).toBe('default');
    c.send({ t: 'subscribe', live: [shellPane, claudePane], preview: [] });
    await c.next((m) => m.t === 'screen' && m.pane === claudePane);
  });

  it('types into a shell pane and streams the output back', async () => {
    const got = c.fresh((m) => m.t === 'screen' && m.pane === shellPane && /^hello-e2e$/m.test(screenText(m)));
    c.send({ t: 'input', id: 'i1', pane: shellPane, text: 'echo hello-e2e', submit: true });
    const ack = await c.next<Extract<ServerMsg, { t: 'ack' }>>((m) => m.t === 'ack' && m.id === 'i1');
    expect(ack.ok).toBe(true);
    await got;
  });

  it('switches the Claude pane to plan mode and back via setMode', async () => {
    c.send({ t: 'setMode', id: 'm1', pane: claudePane, mode: 'plan' });
    const ack = await c.next<Extract<ServerMsg, { t: 'ack' }>>((m) => m.t === 'ack' && m.id === 'm1', 15_000);
    expect(ack).toMatchObject({ ok: true, mode: 'plan' });
    expect(tmux('capture-pane', '-p', '-t', claudePane)).toContain('plan mode on');
    await c.next((m) => m.t === 'panes' && m.panes.some((p) => p.id === claudePane && p.claude?.mode === 'plan'));

    c.send({ t: 'setMode', id: 'm2', pane: claudePane, mode: 'default' });
    const ack2 = await c.next<Extract<ServerMsg, { t: 'ack' }>>((m) => m.t === 'ack' && m.id === 'm2', 15_000);
    expect(ack2).toMatchObject({ ok: true, mode: 'default' });
  });

  it('sends multi-line input as one bracketed paste then submits', async () => {
    const got = c.fresh((m) => m.t === 'screen' && m.pane === claudePane && screenText(m).includes('received: line one | line two'));
    c.send({ t: 'input', id: 'i2', pane: claudePane, text: 'line one\nline two', submit: true });
    await c.next((m) => m.t === 'ack' && m.id === 'i2' && m.ok);
    await got;
  });

  it('sends named keys', async () => {
    const got = c.fresh((m) => m.t === 'screen' && m.pane === claudePane && screenText(m).includes('interrupted'));
    c.send({ t: 'keys', id: 'k1', pane: claudePane, keys: ['C-c'] });
    await c.next((m) => m.t === 'ack' && m.id === 'k1' && m.ok);
    await got;
  });

  it('answers history requests without replacing the live screen', async () => {
    c.send({ t: 'history', id: 'h1', pane: shellPane, lines: 200 });
    const h = await c.next<Extract<ServerMsg, { t: 'screen' }>>((m) => m.t === 'screen' && m.pane === shellPane && !!m.history);
    expect(screenText(h)).toContain('hello-e2e');
    await c.next((m) => m.t === 'ack' && m.id === 'h1' && m.ok);
  });

  it('acks unknown panes with an error', async () => {
    c.send({ t: 'keys', id: 'u1', pane: '%9999', keys: ['Enter'] });
    const ack = await c.next<Extract<ServerMsg, { t: 'ack' }>>((m) => m.t === 'ack' && m.id === 'u1');
    expect(ack.ok).toBe(false);
  });

  it('ingests Claude hooks via the real hook script over the Unix socket; never over TCP (F3)', async () => {
    const secret = readFileSync(join(configDir, 'hook-secret'), 'utf8').trim();
    const sock = join(configDir, `hook-${SOCKET}.sock`);
    expect(serverLog).toContain(`Claude hooks: listening on ${sock}`);
    expect(statSync(sock).isSocket()).toBe(true);
    const body = JSON.stringify({ session_id: 's1', hook_event_name: 'Notification', message: 'Claude needs your permission to use Bash' });
    const headers = { 'x-claudetrol-secret': secret, 'x-tmux-pane': claudePane, 'content-type': 'application/json' };

    // Not on the TCP port (the one cloudflared forwards), whatever the headers.
    expect((await fetch(`${base}/api/hook`, { method: 'POST', body, headers })).status).toBe(404);

    const viaSocket = (h: Record<string, string>) => new Promise<number>((res, rej) => {
      const req = request({ socketPath: sock, path: '/api/hook', method: 'POST', headers: h }, (r) => { r.resume(); res(r.statusCode!); });
      req.on('error', rej);
      req.end(body);
    });
    expect(await viaSocket({ ...headers, 'x-claudetrol-secret': 'nope' })).toBe(403);
    expect(await viaSocket({ ...headers, 'cf-ray': 'abc' })).toBe(403);

    // The real script, as Claude Code runs it in a pane of this tmux server ($TMUX names the server).
    const ev = c.fresh((m) => m.t === 'event' && m.pane === claudePane && m.kind === 'needs_input');
    const r = spawnSync('sh', [join(root, 'hooks/claudetrol-hook.sh')], {
      input: body,
      env: {
        PATH: process.env.PATH, HOME: configDir, CLAUDETROL_CONFIG_DIR: configDir,
        TMUX: `/private/tmp/tmux-${process.getuid?.() ?? 0}/${SOCKET},1,0`, TMUX_PANE: claudePane,
      },
      timeout: 5000,
    });
    expect(r.status).toBe(0);
    await ev;
  });

  it('rate-limits repeated bad tokens (run last: it blocks this IP)', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      statuses.push((await fetch(`${base}/auth?token=bad${i}`, { redirect: 'manual' })).status);
    }
    expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(statuses[10]).toBe(429);
  });

  it('on SIGTERM, removes runtime.json and the hook socket (F3; run last: it stops the server)', async () => {
    const runtimeFile = join(configDir, 'runtime.json');
    const sock = join(configDir, `hook-${SOCKET}.sock`);
    const runtime = JSON.parse(readFileSync(runtimeFile, 'utf8')) as { port: number; pid: number };
    expect(runtime.port).toBe(port);
    expect(statSync(runtimeFile).mode & 0o777).toBe(0o600);
    expect(statSync(configDir).mode & 0o777).toBe(0o700);
    expect(existsSync(sock)).toBe(true);
    const exited = new Promise<number | null>((res) => server!.once('exit', (code) => res(code)));
    server!.kill('SIGTERM');
    expect(await exited).toBe(0);
    expect(existsSync(runtimeFile)).toBe(false);
    expect(existsSync(sock)).toBe(false);
  });
});
