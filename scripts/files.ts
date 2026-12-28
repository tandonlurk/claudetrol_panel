// File sharing between devices (PROTOCOL.md P16): npm run files -- <enable|disable|limit|keep-free|status|forget>
import { GB, readFilesConfig, saveFilesConfig } from '../server/src/config';
import { formatBytes } from '../server/src/files/errors';

const USAGE = `Usage:
  npm run files -- enable            share files between your devices (opens LocalSend's port on the network)
  npm run files -- disable
  npm run files -- limit <GB>        most space received files may use (default 20)
  npm run files -- keep-free <GB>    disk space a transfer must leave free (default 10)
  npm run files -- forget <name>     ask again before accepting files from a trusted nearby device
  npm run files -- status`;

function die(msg: string): never {
  console.error(`files: ${msg}\n\n${USAGE}`);
  process.exit(2);
}
function gb(raw: string | undefined): number {
  const n = Number(raw);
  if (!raw || !Number.isFinite(n) || n < 0) die('give a number of gigabytes');
  return Math.round(n * GB);
}

const [cmd, ...args] = process.argv.slice(2);
if (cmd === 'enable') {
  saveFilesConfig({ enabled: true });
  console.log('File sharing is on. Restart the Claudetrol server, and do the same on your other Mac.');
} else if (cmd === 'disable') {
  saveFilesConfig({ enabled: false });
  console.log('File sharing is off. Restart the Claudetrol server.');
} else if (cmd === 'limit') {
  console.log(`Received files may use ${formatBytes(saveFilesConfig({ maxInboxBytes: gb(args[0]) }).maxInboxBytes)}.`);
} else if (cmd === 'keep-free') {
  console.log(`Transfers will leave ${formatBytes(saveFilesConfig({ keepFreeBytes: gb(args[0]) }).keepFreeBytes)} free.`);
} else if (cmd === 'forget') {
  const { trusted } = readFilesConfig();
  const name = args.join(' ');
  const keep = trusted.filter((t) => t.name !== name);
  if (keep.length === trusted.length) die(`no trusted device named "${name}"`);
  saveFilesConfig({ trusted: keep });
  console.log(`Forgot ${name}.`);
} else if (cmd === 'status' || cmd === undefined) {
  const c = readFilesConfig();
  console.log(`File sharing: ${c.enabled ? 'on' : 'off'}\nReceived files: at most ${formatBytes(c.maxInboxBytes)}, leaving ${formatBytes(c.keepFreeBytes)} free`);
  console.log(`Always accepted: ${c.trusted.map((t) => t.name).join(', ') || 'nobody'}`);
} else {
  die(`unknown command: ${cmd}`);
}
