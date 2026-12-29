// Keeps the quick tunnel up: retries the first start, and restarts cloudflared whenever it exits on its own.
// A restarted quick tunnel gets a new hostname, so the Host allow-list follows it (SECURITY-REVIEW F10).
import { setTimeout as delay } from 'node:timers/promises';
import type { HostPolicy } from './hosts';
import type { Tunnel } from './tunnel';

/** Seconds to wait between attempts at the first start; after the last one, it gives up. */
export const STARTUP_BACKOFF_SEC = [15, 30, 60, 120, 240];
/** Seconds to wait before each attempt at a restart. It never gives up: the last value repeats. */
export const RESTART_BACKOFF_SEC = [2, ...STARTUP_BACKOFF_SEC];
/** A tunnel up this long starts the restart delays over; one that dies sooner keeps lengthening them. */
export const STABLE_MS = 5 * 60_000;

export interface SuperviseOptions {
  /** Start one cloudflared. Must give up (kill it and reject) when `signal` aborts. */
  start: (signal: AbortSignal) => Promise<Tunnel>;
  hosts: HostPolicy;
  /** Record the public URL, or undefined while there is none. */
  publish: (url: string | undefined) => void;
  /** An attempt failed, and the next one comes after a wait. */
  waiting?: () => void;
  /** Tell the user about a new tunnel. */
  announce: (url: string, restarted: boolean) => void;
  /** The first start failed for good. Never called once a tunnel has been up. */
  giveUp: (message: string) => void;
  /** Where the server is reachable meanwhile, for the retry messages. */
  localBase: string;
  log?: (text: string) => void;
  warn?: (text: string) => void;
  /** Wait, returning early when `signal` aborts. For tests. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Clock, for tests. */
  now?: () => number;
}

export interface TunnelSupervisor {
  /** Kill cloudflared and never start another. Safe to call more than once. */
  stop(): void;
  /** Resolves once supervision has ended, after stop() or giveUp, and cloudflared has exited. */
  done: Promise<void>;
}

async function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  await delay(ms, undefined, { signal }).catch(() => {});
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function superviseTunnel(o: SuperviseOptions): TunnelSupervisor {
  const log = o.log ?? ((text: string) => console.log(text));
  const warn = o.warn ?? ((text: string) => console.error(text));
  const sleep = o.sleep ?? abortableSleep;
  const now = o.now ?? Date.now;
  const abort = new AbortController();
  const { signal } = abort;
  let current: Tunnel | undefined;

  /** A failure in a callback (say, a full disk) must not end supervision. */
  function guard(what: string, fn: () => void): void {
    try {
      fn();
    } catch (err) {
      warn(`claudetrol: could not ${what}: ${errorText(err)}`);
    }
  }

  // The only loop that starts cloudflared, and it has at most one at a time.
  async function run(): Promise<void> {
    let wasUp = false;
    let attempt = 0; // attempts since the last tunnel was up, for the messages
    let failures = 0; // index into the backoff schedule
    while (!signal.aborted) {
      attempt++;
      const what = wasUp ? 'Restarting' : 'Retrying';
      log(attempt === 1 && !wasUp ? 'Starting cloudflared quick tunnel...' : `${what} tunnel (attempt ${attempt})...`);

      let tunnel: Tunnel;
      try {
        tunnel = await o.start(signal);
      } catch (err) {
        if (signal.aborted) return;
        const msg = errorText(err);
        const rateLimited = /status 429|Tunnelstore|Too Many Requests|rate.?limit/i.test(msg);
        if (!wasUp && (/not installed/i.test(msg) || failures >= STARTUP_BACKOFF_SEC.length)) {
          o.giveUp(msg);
          return;
        }
        const schedule = wasUp ? RESTART_BACKOFF_SEC : STARTUP_BACKOFF_SEC;
        const wait = schedule[Math.min(failures++, schedule.length - 1)]!;
        warn(rateLimited
          ? `claudetrol: Cloudflare is rate-limiting new quick tunnels from this IP (429). Retrying in ${wait}s...`
          : `claudetrol: tunnel failed (${msg.split('\n').pop()}). Retrying in ${wait}s...`);
        warn(`  The local server is still up at ${o.localBase}`);
        guard('say that the tunnel is waiting', () => o.waiting?.());
        await sleep(wait * 1000, signal);
        continue;
      }
      if (signal.aborted) {
        tunnel.stop();
        await tunnel.exited;
        return;
      }

      current = tunnel;
      const upSince = now();
      const hostname = new URL(tunnel.url).hostname;
      o.hosts.addHost(hostname);
      guard('record the tunnel URL', () => o.publish(tunnel.url));
      guard('print the sign-in link', () => o.announce(tunnel.url, wasUp));
      wasUp = true;

      const exit = await tunnel.exited;
      if (signal.aborted) return;
      tunnel.stop(); // already gone; this only releases its process 'exit' handler
      current = undefined;
      // The hostname is dead for good. Sessions are bound to their Host, so publish() ends the ones on it.
      o.hosts.removeHost(hostname);
      guard('record that the tunnel is down', () => o.publish(undefined));

      attempt = 0;
      if (now() - upSince >= STABLE_MS) failures = 0;
      const wait = RESTART_BACKOFF_SEC[Math.min(failures++, RESTART_BACKOFF_SEC.length - 1)]!;
      warn(`claudetrol: cloudflared exited (${exit.status}); the tunnel is down and ${tunnel.url} no longer works.`
        + (exit.output ? `\n${exit.output}` : ''));
      warn(`  Restarting it in ${wait}s. The local server is still up at ${o.localBase}`);
      await sleep(wait * 1000, signal);
    }
  }

  const done = run().catch((err: unknown) => {
    warn(`claudetrol: the tunnel is no longer being restarted: ${errorText(err)}`);
  });

  return {
    done,
    stop() {
      abort.abort();
      current?.stop();
      current = undefined;
    },
  };
}
