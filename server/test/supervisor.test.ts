// The restart supervisor, with fake tunnels and a fake cloudflared script. Never runs the real cloudflared.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createHostPolicy } from '../src/hosts';
import {
  RESTART_BACKOFF_SEC, STABLE_MS, STARTUP_BACKOFF_SEC, superviseTunnel, type SuperviseOptions, type TunnelSupervisor,
} from '../src/supervisor';
import { startTunnel, type Tunnel, type TunnelExit } from '../src/tunnel';

const running: TunnelSupervisor[] = [];
afterEach(async () => {
  for (const s of running.splice(0)) {
    s.stop();
    await s.done;
  }
});

async function until(fn: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A supervisor that records what it does; its waits return at once and are listed in seconds. */
function supervise(start: SuperviseOptions['start'], extra: Partial<SuperviseOptions> = {}) {
  const hosts = createHostPolicy({ bindHost: '127.0.0.1' });
  const seen = {
    waits: [] as number[], published: [] as (string | undefined)[], announced: [] as [string, boolean][],
    gaveUp: [] as string[], warnings: [] as string[],
  };
  const supervisor = superviseTunnel({
    start,
    hosts,
    localBase: 'http://127.0.0.1:7777',
    publish: (url) => seen.published.push(url),
    announce: (url, restarted) => seen.announced.push([url, restarted]),
    giveUp: (msg) => seen.gaveUp.push(msg),
    log: () => {},
    warn: (text) => seen.warnings.push(text),
    sleep: async (ms) => {
      seen.waits.push(ms / 1000);
      await new Promise((r) => setImmediate(r));
    },
    ...extra,
  });
  running.push(supervisor);
  return { supervisor, hosts, seen };
}

/** A tunnel the test can drop, and whether it was stopped. */
function fakeTunnel(name: string) {
  let drop: (exit: TunnelExit) => void = () => {};
  const state = { stopped: false };
  const tunnel: Tunnel = {
    url: `https://${name}.trycloudflare.com`,
    exited: new Promise((r) => { drop = r; }),
    stop() {
      state.stopped = true;
      drop({ status: 'SIGTERM', output: '' });
    },
  };
  return { tunnel, state, drop: () => drop({ status: 'code 1', output: 'ERR gone' }) };
}

/** `start` that takes the next outcome from a list: an Error to reject with, or a tunnel. */
function scripted(outcomes: (Error | Tunnel)[]) {
  const calls = { n: 0 };
  const start = async (): Promise<Tunnel> => {
    const next = outcomes[calls.n++];
    if (next === undefined) throw new Error('nothing more scripted');
    if (next instanceof Error) throw next;
    return next;
  };
  return { start, calls };
}

const fails = (n: number, msg = 'failed to request quick Tunnel: status 429') =>
  Array.from({ length: n }, () => new Error(msg));

describe('first start', () => {
  it('retries with backoff, then gives up', async () => {
    const { start, calls } = scripted(fails(10));
    const { supervisor, seen } = supervise(start);
    await supervisor.done;
    expect(seen.waits).toEqual(STARTUP_BACKOFF_SEC);
    expect(calls.n).toBe(STARTUP_BACKOFF_SEC.length + 1);
    expect(seen.gaveUp).toHaveLength(1);
    expect(seen.warnings.some((w) => w.includes('rate-limiting'))).toBe(true);
  });

  it('gives up at once when cloudflared is not installed', async () => {
    const { start, calls } = scripted(fails(3, 'cloudflared not installed'));
    const { supervisor, seen } = supervise(start);
    await supervisor.done;
    expect(calls.n).toBe(1);
    expect(seen.waits).toEqual([]);
    expect(seen.gaveUp).toEqual(['cloudflared not installed']);
  });

  it('allows the hostname and announces the tunnel once it is up', async () => {
    const a = fakeTunnel('first-up');
    const { start } = scripted([...fails(1), a.tunnel]);
    const { hosts, seen } = supervise(start);
    await until(() => seen.announced.length === 1, 'the tunnel');
    expect(hosts.allows('first-up.trycloudflare.com')).toBe(true);
    expect(seen.published).toEqual([a.tunnel.url]);
    expect(seen.announced).toEqual([[a.tunnel.url, false]]);
    expect(seen.waits).toEqual([15]);
  });

  it('says so before each wait, so the Devices screen can (P19)', async () => {
    const a = fakeTunnel('late');
    const { start } = scripted([...fails(2), a.tunnel]);
    let waiting = 0;
    const { seen } = supervise(start, { waiting: () => { waiting++; } });
    await until(() => seen.announced.length === 1, 'the tunnel');
    expect(waiting).toBe(2);
  });
});

describe('restart', () => {
  it('moves the Host allow-list to the new hostname', async () => {
    const a = fakeTunnel('old-name');
    const b = fakeTunnel('new-name');
    const { start, calls } = scripted([a.tunnel, b.tunnel]);
    const { hosts, seen } = supervise(start);
    await until(() => seen.announced.length === 1, 'the first tunnel');
    a.drop();
    await until(() => seen.announced.length === 2, 'the restart');
    expect(hosts.allows('old-name.trycloudflare.com')).toBe(false);
    expect(hosts.allows('new-name.trycloudflare.com')).toBe(true);
    expect(seen.published).toEqual([a.tunnel.url, undefined, b.tunnel.url]);
    expect(seen.announced[1]).toEqual([b.tunnel.url, true]);
    expect(seen.waits).toEqual([2]);
    expect(seen.warnings.join('\n')).toContain('ERR gone');
    expect(a.state.stopped).toBe(true);
    expect(calls.n).toBe(2);
  });

  it('never gives up, whatever the error, and caps the wait', async () => {
    const a = fakeTunnel('before');
    const b = fakeTunnel('after');
    const errors = [...fails(8), ...fails(2, 'cloudflared not installed')];
    const { start } = scripted([a.tunnel, ...errors, b.tunnel]);
    const { seen } = supervise(start);
    await until(() => seen.announced.length === 1, 'the first tunnel');
    a.drop();
    await until(() => seen.announced.length === 2, 'the restart');
    const cap = RESTART_BACKOFF_SEC.at(-1)!;
    expect(seen.waits).toEqual([...RESTART_BACKOFF_SEC, cap, cap, cap, cap, cap]);
    expect(seen.gaveUp).toEqual([]);
  });

  it('keeps lengthening the wait for a flapping tunnel, and starts over after a stable one', async () => {
    let clock = 0;
    const tunnels = ['a', 'b', 'c', 'd', 'e'].map(fakeTunnel);
    const { start } = scripted(tunnels.map((t) => t.tunnel));
    const { seen } = supervise(start, { now: () => clock });
    for (const [i, lived] of [1000, 1000, 1000, STABLE_MS].entries()) {
      await until(() => seen.announced.length === i + 1, `tunnel ${i}`);
      clock += lived;
      tunnels[i]!.drop();
    }
    await until(() => seen.announced.length === 5, 'the last tunnel');
    expect(seen.waits).toEqual([2, 15, 30, 2]);
  });

  it('survives callbacks that throw', async () => {
    const a = fakeTunnel('one');
    const b = fakeTunnel('two');
    const { start } = scripted([a.tunnel, b.tunnel]);
    const { hosts, seen } = supervise(start, { publish: () => { throw new Error('disk full'); } });
    await until(() => seen.announced.length === 1, 'the first tunnel');
    a.drop();
    await until(() => seen.announced.length === 2, 'the restart');
    expect(hosts.allows('two.trycloudflare.com')).toBe(true);
    expect(seen.warnings.some((w) => w.includes('disk full'))).toBe(true);
  });
});

describe('stop', () => {
  it('stops the running tunnel and does not restart it', async () => {
    const a = fakeTunnel('stopped');
    const { start, calls } = scripted([a.tunnel, fakeTunnel('never').tunnel]);
    const { supervisor, seen } = supervise(start);
    await until(() => seen.announced.length === 1, 'the tunnel');
    supervisor.stop();
    supervisor.stop();
    await supervisor.done;
    expect(a.state.stopped).toBe(true);
    expect(calls.n).toBe(1);
    expect(seen.waits).toEqual([]);
    // Nothing is published afterwards: on shutdown runtime.json must stay removed.
    expect(seen.published).toEqual([a.tunnel.url]);
  });

  it('cuts a wait short and starts nothing more', async () => {
    const a = fakeTunnel('dropped');
    const { start, calls } = scripted([a.tunnel, fakeTunnel('never').tunnel]);
    // The real sleep: stop() has to end it.
    const { supervisor, seen } = supervise(start, { sleep: undefined });
    await until(() => seen.announced.length === 1, 'the tunnel');
    a.drop();
    await until(() => seen.published.length === 2, 'the tunnel to be seen down');
    const at = Date.now();
    supervisor.stop();
    await supervisor.done;
    expect(Date.now() - at).toBeLessThan(1000);
    expect(calls.n).toBe(1);
  });
});

describe('with a fake cloudflared process', () => {
  let dir: string;
  let fake: string;
  let pids: string;
  let mode: string;
  const spawned = (): number[] => (existsSync(pids) ? readFileSync(pids, 'utf8').trim().split('\n').map(Number) : []);
  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const start = (signal: AbortSignal) => startTunnel(1, { bin: process.execPath, binArgs: [fake], signal, timeoutMs: 5000 });

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'ct-supervise-'));
    pids = join(dir, 'pids');
    mode = join(dir, 'mode');
    fake = join(dir, 'fake.mjs');
    // mode "ok": print a URL numbered by how many have run, and stay up. "fail": exit. "hang": no URL.
    writeFileSync(fake, `
      import { appendFileSync, readFileSync } from 'node:fs';
      appendFileSync(${JSON.stringify(pids)}, process.pid + '\\n');
      const n = readFileSync(${JSON.stringify(pids)}, 'utf8').trim().split('\\n').length;
      const mode = readFileSync(${JSON.stringify(mode)}, 'utf8');
      if (mode === 'fail') process.exit(1);
      if (mode === 'ok') process.stderr.write('INF https://fake-' + n + '.trycloudflare.com\\n');
      setInterval(() => {}, 1000);
    `);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  afterEach(() => rmSync(pids, { force: true }));

  it('restarts a killed cloudflared, through failed attempts, one process at a time', async () => {
    writeFileSync(mode, 'ok');
    const listeners = process.listenerCount('exit');
    const { supervisor, hosts, seen } = supervise(start, {
      sleep: async (ms) => {
        seen.waits.push(ms / 1000);
        expect(spawned().filter(alive)).toEqual([]);
        writeFileSync(mode, seen.waits.length < 3 ? 'fail' : 'ok');
      },
    });
    await until(() => seen.announced.length === 1, 'the first tunnel');
    process.kill(spawned()[0]!, 'SIGKILL');
    await until(() => seen.announced.length === 2, 'the restart');
    expect(seen.waits).toEqual([2, 15, 30]);
    expect(seen.announced[1]).toEqual(['https://fake-4.trycloudflare.com', true]);
    expect(hosts.allows('fake-1.trycloudflare.com')).toBe(false);
    expect(hosts.allows('fake-4.trycloudflare.com')).toBe(true);
    expect(spawned().filter(alive)).toEqual([spawned()[3]]);

    supervisor.stop();
    await supervisor.done;
    expect(spawned()).toHaveLength(4);
    expect(spawned().filter(alive)).toEqual([]);
    expect(process.listenerCount('exit')).toBe(listeners);
  });

  it('stop() during a restart attempt kills that cloudflared too', async () => {
    writeFileSync(mode, 'ok');
    const listeners = process.listenerCount('exit');
    const { supervisor, seen } = supervise(start, { sleep: async () => writeFileSync(mode, 'hang') });
    await until(() => seen.announced.length === 1, 'the first tunnel');
    process.kill(spawned()[0]!, 'SIGKILL');
    await until(() => spawned().length === 2, 'the second attempt');
    supervisor.stop();
    await supervisor.done;
    expect(spawned().filter(alive)).toEqual([]); // done means cloudflared is gone too
    expect(process.listenerCount('exit')).toBe(listeners);
    expect(seen.announced).toHaveLength(1);
  });
});
