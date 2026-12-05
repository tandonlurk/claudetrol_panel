// Claudetrol server entry point: parse flags, wire modules, serve, optionally open a quick tunnel.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import qrcode from 'qrcode-terminal';
import { DEFAULT_PORT } from '@claudetrol/shared';
import { createActions } from './actions';
import { createAuth } from './auth';
import {
  hookSocketPath, loadOrCreateSecret, removeRuntimeInfo, rotateSecret, writeRuntimeInfo, type RuntimeInfo,
} from './config';
import { parseHookRequest } from './hooks';
import { createHostPolicy } from './hosts';
import { createServer } from './http';
import { loginLines, showsLocalLink } from './links';
import { createPaneStore } from './poller';
import { parseStatus } from './status';
import { createTmuxClient } from './tmux';
import { startTunnel, type Tunnel } from './tunnel';

const USAGE = `Usage: npm start -- [options]

  --port <n>        Port to listen on (default ${DEFAULT_PORT})
  --host <addr>     Address to bind (default 127.0.0.1; anything else exposes terminal control to the network)
  --socket <name>   Use an isolated tmux server (tmux -L <name>) instead of your default one
  --tunnel          Start a cloudflared quick tunnel and print a QR code for your phone
  --local-link      With --tunnel, also print a sign-in link for this Mac (always printed without --tunnel)
  --rotate-token    Generate a new access token (signs out every device)
  -h, --help        Show this help

kill -USR1 <pid> prints fresh sign-in links.
`;

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function fail(msg: string): never {
  console.error(`claudetrol: ${msg}\n\n${USAGE}`);
  process.exit(2);
}

function parseCli() {
  try {
    const { values } = parseArgs({
      args: process.argv.slice(2),
      options: {
        port: { type: 'string' },
        host: { type: 'string', default: '127.0.0.1' },
        socket: { type: 'string' },
        tunnel: { type: 'boolean', default: false },
        'local-link': { type: 'boolean', default: false },
        'rotate-token': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help) {
      console.log(USAGE);
      process.exit(0);
    }
    const port = values.port === undefined ? DEFAULT_PORT : Number(values.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) fail(`invalid --port: ${values.port}`);
    if (values.socket !== undefined && !/^[\w.-]+$/.test(values.socket)) fail(`invalid --socket: ${values.socket}`);
    return {
      port, host: values.host, socket: values.socket, tunnel: values.tunnel, localLink: values['local-link'],
      rotateToken: values['rotate-token'],
    };
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}

/** Host to print in the local URL for the address we bound. */
function urlHost(host: string): string {
  if (host === '0.0.0.0' || host === '::') return '127.0.0.1';
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

async function main(): Promise<void> {
  const cli = parseCli();
  const serverVersion = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;
  const staticDir = fileURLToPath(new URL('../../web/dist', import.meta.url));

  if (!LOOPBACK.has(cli.host)) {
    const bar = '!'.repeat(72);
    console.warn(`\n${bar}\n  WARNING: binding to ${cli.host}, not loopback.\n`
      + `  Anyone who can reach this address and has the token can type into your terminals.\n`
      + `  Prefer the default 127.0.0.1 plus --tunnel for phone access.\n${bar}\n`);
  }

  const tmux = createTmuxClient({ socket: cli.socket });
  const store = createPaneStore({ tmux });
  const actions = createActions({
    tmux,
    readMode: async (p) => parseStatus((await tmux.capture(p, { ansi: false })).lines).mode,
    refresh: (p) => store.refresh(p),
  });
  const token = (cli.rotateToken ? rotateSecret : loadOrCreateSecret)('token');
  const hookSecret = loadOrCreateSecret('hook-secret');
  const auth = createAuth({ token });
  // Requests must name this server in Host (F10); the tunnel's hostname is added once it's known.
  const hosts = createHostPolicy({ bindHost: cli.host });
  const server = createServer({ store, actions, auth, hookSecret, parseHookRequest, staticDir, serverVersion, hosts });

  let tunnel: Tunnel | undefined;
  let localBase: string | undefined; // set once listening
  let shuttingDown = false;
  const shutdown = async (code: number): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    setTimeout(() => process.exit(code), 3000).unref();
    removeRuntimeInfo(process.pid);
    tunnel?.stop();
    store.stop();
    await server.close().catch(() => {});
    process.exit(code);
  };
  // Sign-in links carry one-time codes, never the long-lived token (F7). SIGUSR1 prints fresh ones without
  // a restart. The server never reads its terminal: a background job that does is stopped (F19).
  const printLogin = (): void => {
    const lines = loginLines({
      localBase, tunnel: cli.tunnel, localLink: cli.localLink, tunnelUrl: tunnel?.url, pid: process.pid,
      issueCode: () => auth.issueCode().code,
    });
    for (const line of lines) {
      if ('qr' in line) qrcode.generate(line.qr, { small: true }, (q) => console.log(q));
      else if (line.warn) console.warn(line.text);
      else console.log(line.text);
    }
  };
  // Before the first await: until it has a handler, SIGUSR1 starts Node's inspector, and SIGHUP (the
  // terminal closing) would skip the cleanup (F21).
  process.on('SIGINT', () => void shutdown(0));
  process.on('SIGTERM', () => void shutdown(0));
  process.on('SIGHUP', () => void shutdown(0));
  process.on('SIGUSR1', printLogin);
  process.on('exit', () => removeRuntimeInfo(process.pid));

  await store.start();
  const port = await server.listen(cli.port, cli.host);
  const hookSock = hookSocketPath(cli.socket);
  let hooksNote = `Claude hooks: listening on ${hookSock}`;
  try {
    await server.listenHook(hookSock);
  } catch (err) {
    hooksNote = `Claude hooks: OFF for this server (${err instanceof Error ? err.message : String(err)}). `
      + 'Status still comes from the screen.';
  }
  const runtime: RuntimeInfo = { port, pid: process.pid, startedAt: Date.now() };
  writeRuntimeInfo(runtime);

  const panes = store.getPanes().length;
  console.log(`\nClaudetrol ${serverVersion} listening on ${cli.host}:${port}`
    + (cli.socket ? ` (tmux socket: ${cli.socket})` : ''));
  console.log(`Panes: ${panes}`);
  console.log(hooksNote);

  localBase = `http://${urlHost(cli.host)}:${port}`;
  if (showsLocalLink(cli)) printLogin(); // with --tunnel alone, the first link is the phone's, once it's up

  if (cli.tunnel) {
    // Cloudflare rate-limits quick-tunnel creation per IP (HTTP 429 "Tunnelstore request failed"),
    // which is easy to hit after a few restarts. Retry with backoff; the local server keeps running.
    const backoffSec = [15, 30, 60, 120, 240];
    for (let attempt = 0; !tunnel; attempt++) {
      console.log(attempt === 0 ? 'Starting cloudflared quick tunnel...' : `Retrying tunnel (attempt ${attempt + 1})...`);
      try {
        tunnel = await startTunnel(port);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const rateLimited = /status 429|Tunnelstore|Too Many Requests|rate.?limit/i.test(msg);
        const retryable = !/not installed/i.test(msg);
        if (!retryable || attempt >= backoffSec.length || shuttingDown) {
          console.error(`claudetrol: tunnel failed: ${msg}`);
          await shutdown(1);
          return;
        }
        const wait = backoffSec[attempt]!;
        console.error(rateLimited
          ? `claudetrol: Cloudflare is rate-limiting new quick tunnels from this IP (429). Retrying in ${wait}s...`
          : `claudetrol: tunnel failed (${msg.split('\n').pop()}). Retrying in ${wait}s...`);
        console.error(`  The local server is still up at ${localBase}`);
        await new Promise((r) => setTimeout(r, wait * 1000));
        if (shuttingDown) return;
      }
    }
    hosts.addHost(new URL(tunnel.url).hostname);
    console.log(`\nPublic URL: ${tunnel.url} (it may take a few seconds before it's reachable)`);
    printLogin();
    writeRuntimeInfo({ ...runtime, tunnelUrl: tunnel.url });
  }
}

main().catch((err: unknown) => {
  console.error('claudetrol: failed to start:', err instanceof Error ? err.message : err);
  process.exit(1);
});
