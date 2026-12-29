// Manage the other Macs whose panes this server lists (PROTOCOL.md P15): npm run peer -- <add|remove|list> ...
import { PEER_NAME_RE, normalizePeerUrl, readPeers, removePeer, savePeer } from '../server/src/config';

const USAGE = `Usage:
  npm run peer -- add <name> <url> <token>   e.g. add air http://air.local:7777 <64 hex characters>
  npm run peer -- remove <name>
  npm run peer -- share <name> on|off        let that Mac browse and fetch this Mac's files (default off)
  npm run peer -- list
The token is the contents of ~/.config/claudetrol/token on the other Mac. Restart the server to pick up a new peer.
Devices > Add a Mac in the app needs neither a token nor a restart.`;

const [cmd, ...args] = process.argv.slice(2);

function die(msg: string): never {
  console.error(`peer: ${msg}\n\n${USAGE}`);
  process.exit(2);
}

if (cmd === 'add') {
  const [rawName, rawUrl, token] = args;
  const name = (rawName ?? '').toLowerCase();
  if (!PEER_NAME_RE.test(name)) die('name must be a-z, 0-9, - or _ (max 32)');
  const url = normalizePeerUrl(rawUrl);
  if (!url) die('url must start with http:// or https://');
  if (!/^[0-9a-f]{64}$/.test(token ?? '')) die('token must be the 64 hex characters in the other Mac\'s token file');
  const old = readPeers().file.peers.find((p) => p.name === name); // a new address or token keeps the sharing choice
  savePeer({ name, url, token: token!, ...(old?.share ? { share: true } : {}) });
  console.log(`Saved peer ${name} (${url}). Restart the server to connect.`);
} else if (cmd === 'remove') {
  const name = (args[0] ?? '').toLowerCase();
  const linked = readPeers().file.peers.some((p) => p.name === name && p.key !== undefined);
  console.log(!removePeer(name) ? `No peer named ${name}.`
    : `Removed ${name}. Restart the server.${linked ? ` ${name} still lists this Mac: remove it there too, under Devices.` : ''}`);
} else if (cmd === 'share') {
  const name = (args[0] ?? '').toLowerCase();
  const peer = readPeers().file.peers.find((p) => p.name === name);
  if (!peer) die(`no peer named ${name || '(none given)'}`);
  if (args[1] !== 'on' && args[1] !== 'off') die('say on or off');
  const { share: _old, ...rest } = peer;
  savePeer({ ...rest, ...(args[1] === 'on' ? { share: true } : {}) });
  console.log(args[1] === 'on'
    ? `${name} may now browse and fetch files from this Mac (home folder, minus hidden and protected files). Restart the server.`
    : `${name} can no longer read this Mac's files.`);
} else if (cmd === 'list') {
  const { file, problems } = readPeers();
  if (!file.peers.length) console.log('No peers.');
  for (const p of file.peers) console.log(`${p.name}  ${p.url}${p.key !== undefined ? '  (added in the app)' : ''}${p.share ? '  (may read files here)' : ''}`);
  for (const problem of problems) console.warn(`problem: ${problem}`);
} else {
  die(cmd ? `unknown command: ${cmd}` : 'missing command');
}
