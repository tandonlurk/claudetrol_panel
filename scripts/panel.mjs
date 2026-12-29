// npm run panel: from a fresh clone (or a pull) to a QR code in one command. Checks tmux and cloudflared,
// installs packages when they don't match the lockfile, builds the app, then becomes the server.
// Plain Node with no packages, because it runs before `npm install` ever has.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DEFAULT_PORT = 7777; // DEFAULT_PORT in shared/src/protocol.ts, which needs tsx to load

const USAGE = `Usage: npm run panel [-- options]

Sets up whatever is missing, starts Claudetrol and opens a page with a QR code for your phone.

  --local           This Mac only: no tunnel
  --no-open         Don't open the page; the terminal shows the QR code too
  -h, --help        Show this help

Other options go to the server: --port <n>, --socket <name>, --local-link, --host <addr>, --rotate-token.
`;

function fail(msg) {
  console.error(`claudetrol: ${msg}`);
  process.exit(1);
}

const step = (msg) => console.log(`• ${msg}`);

function readJson(...path) {
  try {
    return JSON.parse(readFileSync(join(...path), 'utf8'));
  } catch {
    return undefined;
  }
}

function hasCommand(cmd, versionArg) {
  return !spawnSync(cmd, [versionArg], { stdio: 'ignore' }).error;
}

function run(what, cmd, args) {
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit' });
  if (r.error) fail(`${what} failed: ${r.error.message}`);
  if (r.status !== 0) fail(`${what} failed (see above).`);
}

function checkNode() {
  const need = readJson(ROOT, 'package.json').engines.node.replace('>=', '');
  const [major, minor] = need.split('.').map(Number);
  const [haveMajor, haveMinor] = process.versions.node.split('.').map(Number);
  if (haveMajor < major || (haveMajor === major && haveMinor < minor)) {
    fail(`needs Node ${need} or later; this is ${process.versions.node}. Update it (brew install node, or nodejs.org), then retry.`);
  }
}

/** Whether node_modules lacks something the lockfile has. npm records what it installed in .package-lock.json. */
function needsInstall() {
  const want = readJson(ROOT, 'package-lock.json')?.packages ?? {};
  const have = readJson(ROOT, 'node_modules', '.package-lock.json')?.packages;
  if (!have) return true;
  return Object.entries(want).some(([path, p]) => path.includes('node_modules/')
    && (have[path] ? have[path].version !== p.version : !p.optional)); // optional: other platforms' binaries
}

/** Asks on the terminal. No terminal, or Ctrl-D, counts as no. */
function confirm(question) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return Promise.resolve(false);
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
    rl.on('close', () => resolve(false)); // after an answer, this does nothing
    rl.question(`${question} [Y/n] `, (answer) => {
      resolve(/^(y|yes|)$/i.test(answer.trim()));
      rl.close();
    });
  });
}

/** Makes sure tmux is there, and cloudflared unless `local`. Returns whether a tunnel is possible. */
async function checkTools(local) {
  const missing = () => [
    ...(hasCommand('tmux', '-V') ? [] : ['tmux']),
    ...(local || hasCommand('cloudflared', '--version') ? [] : ['cloudflared']),
  ];
  let need = missing();
  if (need.length && hasCommand('brew', '--version')) {
    if (await confirm(`Claudetrol needs ${need.join(' and ')}. Install with Homebrew now?`)) {
      run('brew install', 'brew', ['install', ...need]);
      need = missing();
    }
  }
  const how = (tool) => (process.platform === 'darwin' ? `brew install ${tool}` : `install ${tool} with your package manager`);
  if (need.includes('tmux')) fail(`tmux is not installed. Get it (${how('tmux')}), then retry.`);
  if (need.includes('cloudflared')) {
    console.warn(`! cloudflared is not installed, so your phone can't connect: this Mac only for now.\n`
      + `  For phone access: ${how('cloudflared')}, then run this again.`);
    return false;
  }
  return !local;
}

/** The value of `--name x` or `--name=x`. */
function option(args, name) {
  const i = args.findIndex((a) => a === name || a.startsWith(`${name}=`));
  if (i < 0) return undefined;
  return args[i] === name ? args[i + 1] : args[i].slice(name.length + 1);
}

/** With no tmux session the panel is empty, so say how to fill it. */
function checkSessions(socket) {
  const server = socket ? ['-L', socket] : [];
  if (spawnSync('tmux', [...server, 'list-sessions'], { stdio: 'ignore' }).status === 0) return;
  console.warn(`! No tmux session is running, so the panel will be empty. In another terminal, run\n`
    + `  ${['tmux', ...server, 'new', '-s', 'work'].join(' ')}\n`
    + '  and start claude in it. It shows up in the panel on its own.');
}

/** Before the build, which would swap the app out from under a server that's running. */
async function checkPort(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return; // 0 picks a free one; the server rejects the rest
  const taken = await new Promise((resolve) => {
    const s = connect({ port, host: '127.0.0.1' });
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });
  if (!taken) return;
  const dir = process.env.CLAUDETROL_CONFIG_DIR ?? join(homedir(), '.config', 'claudetrol');
  const running = readJson(dir, 'runtime.json');
  if (running?.port === port && Number.isInteger(running.pid)) {
    fail(`already running on port ${port} (pid ${running.pid}).\n`
      + `  For a new QR code or link in its terminal: kill -USR1 ${running.pid}\n`
      + `  To restart it, stop it there with Ctrl-C first.`);
  }
  fail(`port ${port} is used by another program. Pick another: npm run panel -- --port ${port + 1}`);
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('-h') || argv.includes('--help')) {
    console.log(USAGE);
    return;
  }
  checkNode();
  if (process.platform === 'win32') fail('needs tmux, which Windows lacks. Run it inside WSL.');
  const local = argv.includes('--local');
  // Nobody would see the page over ssh, or when a script runs this.
  const open = !argv.includes('--no-open') && process.stdout.isTTY && !process.env.SSH_CONNECTION;
  const args = argv.filter((a) => !['--local', '--tunnel', '--no-open', '--open'].includes(a));
  await checkPort(Number(option(args, '--port') ?? DEFAULT_PORT));
  const tunnel = await checkTools(local);
  checkSessions(option(args, '--socket'));

  if (needsInstall()) {
    step('Installing packages (first run, or they changed)');
    run('npm ci', 'npm', ['ci', '--include=dev', '--no-audit', '--no-fund']);
  }
  step('Building the app');
  run('The build', 'npm', ['run', '--silent', 'build', '-w', 'web', '--', '--logLevel', 'warn']);

  step(tunnel ? 'Starting, then opening a tunnel for your phone (a few seconds)' : 'Starting');
  // In this process rather than a child, so Ctrl-C, SIGTERM and SIGUSR1 reach the server directly.
  const entry = join(ROOT, 'server', 'src', 'index.ts');
  process.argv = [process.argv[0], entry, ...args, ...(tunnel ? ['--tunnel'] : []), ...(open ? ['--open'] : [])];
  const { register } = await import('tsx/esm/api');
  register();
  await import(pathToFileURL(entry).href);
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
