// Claudetrol server entry point: parse flags, wire modules, serve, optionally open a quick tunnel.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import qrcode from 'qrcode-terminal';
import { DEFAULT_PORT } from '@claudetrol/shared';
import { createActions } from './actions';
import { createAuth } from './auth';
import { openInBrowser } from './browser';
import { createCompositeActions, createCompositeStore } from './composite';
import { createMacs } from './link/macs';
import { createPairing } from './link/pairing';
import { createLinkService } from './link/service';
import { hostname } from 'node:os';
import {
  hookSocketPath, loadOrCreateSecret, readFilesConfig, readPeers, removeRuntimeInfo, rotateSecret, writeRuntimeInfo, type RuntimeInfo,
} from './config';
import { createDevicesService } from './devices';
import { startFiles } from './files';
import { parseHookRequest } from './hooks';
import { createHostPolicy } from './hosts';
import { createServer } from './http';
import { loginLines, showsLocalLink } from './links';
import { defaultMemesDir, scanMemes } from './memes';
import { createPaneStore } from './poller';
import { parseStatus } from './status';
import { superviseTunnel, type TunnelSupervisor } from './supervisor';
import { createTmuxClient, tooOldTmux } from './tmux';
import { startTunnel } from './tunnel';

const USAGE = `Usage: npm start -- [options]

  --port <n>        Port to listen on (default ${DEFAULT_PORT})
  --host <addr>     Address to bind (default 127.0.0.1; anything else exposes terminal control to the network)
  --socket <name>   Use an isolated tmux server (tmux -L <name>) instead of your default one
  --tunnel          Start a cloudflared quick tunnel and print a QR code for your phone; if it
                    drops, restart it (at a new address) and print a new one
  --local-link      With --tunnel, also print a sign-in link for this Mac (always printed without --tunnel)
  --open            Open the setup page, which shows the QR code, in this Mac's browser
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
        open: { type: 'boolean', default: false },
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
      open: values.open, rotateToken: values['rotate-token'],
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
  const localStore = createPaneStore({ tmux });
  const localActions = createActions({
    tmux,
    readMode: async (p) => parseStatus((await tmux.capture(p, { ansi: false })).lines).mode,
    refresh: (p) => localStore.refresh(p),
  });
  const { file: peersFile, problems: peerProblems } = readPeers();
  for (const problem of peerProblems) console.warn(`claudetrol: peers.json: ${problem}`);
  const localName = peersFile.name ?? hostname().replace(/\.local$/i, '');
  const token = (cli.rotateToken ? rotateSecret : loadOrCreateSecret)('token');
  const hookSecret = loadOrCreateSecret('hook-secret');
  const auth = createAuth({ token });
  const devices = createDevicesService({ auth });
  if (cli.tunnel) devices.setTunnel('starting');
  // P15, P20: other Macs in peers.json join this server's pane list, now or while it runs. With none, nothing changes.
  const macs = createMacs({ name: localName, auth, online: devices.linkOnline, createLinks: createLinkService, createPairing });
  const { peers } = macs;
  devices.useMacs(macs);
  const store = createCompositeStore({ local: localStore, localName, peers });
  const actions = createCompositeActions(localActions, store.peer);
  // Requests must name this server in Host (F10); the tunnel's hostname is added while the tunnel is up.
  const hosts = createHostPolicy({ bindHost: cli.host });
  const memesDir = defaultMemesDir();
  // Set as startup gets to them: shutdown may run before that.
  let files: Awaited<ReturnType<typeof startFiles>> | undefined;
  let server: ReturnType<typeof createServer> | undefined;
  let supervisor: TunnelSupervisor | undefined;
  let tunnelUrl: string | undefined; // set while the tunnel is up
  let localBase: string | undefined; // set once listening
  let shuttingDown = false;
  const shutdown = async (code: number): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    setTimeout(() => process.exit(code), 3000).unref();
    removeRuntimeInfo(process.pid);
    supervisor?.stop();
    devices.stop();
    macs.stop();
    store.stop();
    await files?.service.stop().catch(() => {});
    await server?.close().catch(() => {});
    await supervisor?.done; // cloudflared takes a while to go, and would outlive us
    process.exit(code);
  };
  // Sign-in links carry one-time codes, never the long-lived token (F7). SIGUSR1 prints fresh ones without
  // a restart. The server never reads its terminal: a background job that does is stopped (F19).
  const printLogin = (): void => {
    const lines = loginLines({
      localBase, tunnel: cli.tunnel, localLink: cli.localLink, tunnelUrl, pid: process.pid,
      issueCode: () => auth.issueCode().code,
    });
    for (const line of lines) {
      if ('qr' in line) qrcode.generate(line.qr, { small: true }, (q) => console.log(q));
      else if (line.warn) console.warn(line.text);
      else console.log(line.text);
    }
  };
  // Before the first await: until it has a handler, SIGUSR1 starts Node's inspector, and SIGHUP (the
  // terminal closing) would skip the cleanup (F21). A shutdown can run half-way through what follows, so
  // it takes whatever exists by then, and startup stops after the await it was in.
  process.on('SIGINT', () => void shutdown(0));
  process.on('SIGTERM', () => void shutdown(0));
  process.on('SIGHUP', () => void shutdown(0));
  process.on('SIGUSR1', printLogin);
  process.on('exit', () => removeRuntimeInfo(process.pid));

  const oldTmux = await tooOldTmux();
  if (shuttingDown) return;
  if (oldTmux) {
    console.error(`claudetrol: tmux ${oldTmux} is too old; Claudetrol needs tmux 3.0 or later`);
    process.exit(1);
  }

  // P16: opt-in, because it opens a port on the network. A failure to start it leaves the rest working.
  let filesNote = 'Files: off (npm run files -- enable)';
  if (readFilesConfig().enabled) {
    try {
      files = await startFiles({ name: localName.toLowerCase(), peers });
      filesNote = `Files: on, receiving on port ${files.port} into ${files.inbox}`;
    } catch (err) {
      filesNote = `Files: OFF (${err instanceof Error ? err.message : String(err)})`;
    }
  }
  if (shuttingDown) return;
  macs.attach({ store, ...(files ? { files } : {}) });
  server = createServer({
    store, actions, auth, hookSecret, parseHookRequest, staticDir, serverVersion, hosts, memesDir, devices, links: macs.links,
    ...(files ? { files: files.service } : {}),
  });

  await store.start();
  if (shuttingDown) return;
  const port = await server.listen(cli.port, cli.host);
  const hookSock = hookSocketPath(cli.socket);
  let hooksNote = `Claude hooks: listening on ${hookSock}`;
  try {
    await server.listenHook(hookSock);
  } catch (err) {
    hooksNote = `Claude hooks: OFF for this server (${err instanceof Error ? err.message : String(err)}). `
      + 'Status still comes from the screen.';
  }
  await macs.start();
  if (shuttingDown) return;
  const runtime: RuntimeInfo = { port, pid: process.pid, startedAt: Date.now() };
  writeRuntimeInfo(runtime);

  const panes = store.getPanes().length;
  console.log(`\nClaudetrol ${serverVersion} listening on ${cli.host}:${port}`
    + (cli.socket ? ` (tmux socket: ${cli.socket})` : ''));
  console.log(`Panes: ${panes}`);
  if (peers.length) console.log(`Peers: ${peers.map((p) => p.name).join(', ')} (this Mac is "${localName}")`);
  console.log(hooksNote);
  console.log(filesNote);
  const memes = await scanMemes(memesDir);
  if (memes.files.length || memes.skipped) {
    console.log(`Memes: ${memes.files.length} from ${memesDir}`
      + (memes.skipped ? ` (${memes.skipped} skipped: see memes/README.md for the limits)` : ''));
  }

  localBase = `http://${urlHost(cli.host)}:${port}`;
  if (showsLocalLink(cli)) printLogin(); // with --tunnel alone, the first link is the phone's, once it's up

  if (cli.open && !shuttingDown) {
    // The page shows the phone's QR code once the tunnel is up. The fragment says where to go after signing in.
    openInBrowser(`${localBase}/auth?code=${auth.issueCode().code}#/devices`).then(
      () => console.log(`Opened Claudetrol in your browser.${cli.tunnel ? ' The page shows the QR code for your phone too.' : ''}\n`),
      () => console.warn(`Couldn't open a browser. Use the ${cli.tunnel ? 'QR code' : 'link'} here instead.\n`),
    );
  }

  if (cli.tunnel && !shuttingDown) {
    // Cloudflare rate-limits quick-tunnel creation per IP (HTTP 429 "Tunnelstore request failed"), which
    // is easy to hit after a few restarts, so starts are retried with backoff. The local server keeps running.
    supervisor = superviseTunnel({
      start: (signal) => startTunnel(port, { signal }),
      hosts,
      localBase,
      publish: (url) => {
        tunnelUrl = url;
        devices.setTunnel(url === undefined ? 'retrying' : 'up', url);
        macs.links.setAddress(url);
        writeRuntimeInfo(url === undefined ? runtime : { ...runtime, tunnelUrl: url });
      },
      waiting: () => devices.setTunnel('retrying'),
      announce: (url, restarted) => {
        console.log(`\n${restarted ? 'Tunnel restarted. New public URL' : 'Public URL'}: ${url} `
          + '(it may take a few seconds before it\'s reachable)');
        if (restarted) console.log('The old address is gone: sign in again with the new link or QR code.');
        printLogin();
      },
      giveUp: (msg) => {
        console.error(`claudetrol: tunnel failed: ${msg}`);
        void shutdown(1);
      },
    });
  }
}

main().catch((err: unknown) => {
  console.error('claudetrol: failed to start:', err instanceof Error ? err.message : err);
  process.exit(1);
});
