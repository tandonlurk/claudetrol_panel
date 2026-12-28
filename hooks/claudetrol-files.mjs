#!/usr/bin/env node
// Finds and fetches files on the user's other Macs, for agents and people at a terminal (PROTOCOL.md P16).
// `npm run files:install` puts a read-only copy in the config dir; re-run it after changing this file.
// It asks the Claudetrol server on this Mac, over the private Unix socket the hooks use. No dependencies.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';

const USAGE = `Usage: claudetrol-files <command>
  find <name> [--host <mac>]   search file and folder names on every Mac (or one)
  ls [<mac>:]<path>            list a folder, e.g. air:~/Documents
  get <mac>:<path>             copy a file or folder to this Mac and print where it is
  space                        room for received files on this Mac
  hosts                        the Macs that can be reached

Only files in the home folder are shared; hidden files, ~/Library and files that look like secrets are not.
Exit codes: 0 ok, 1 failed, 2 usage, 3 not found, 4 not enough space, 5 other Mac offline or sharing off, 6 not allowed.`;

const EXIT = { not_found: 3, no_space: 4, offline: 5, off: 5, unsupported: 5, denied: 6, bad_request: 2 };
const DIR = process.env.CLAUDETROL_CONFIG_DIR ?? join(homedir(), '.config', 'claudetrol');

class Failure extends Error {
  constructor(message, code) { super(message); this.exit = EXIT[code] ?? 1; }
}

/** The server for this pane's tmux server, else the default one, else the only one there is. */
function socketPath() {
  const names = [];
  if (process.env.TMUX) names.push(process.env.TMUX.split(',')[0].split('/').pop());
  names.push('default');
  for (const n of names) if (existsSync(join(DIR, `hook-${n}.sock`))) return join(DIR, `hook-${n}.sock`);
  const all = existsSync(DIR) ? readdirSync(DIR).filter((f) => /^hook-.+\.sock$/.test(f)) : [];
  if (all.length === 1) return join(DIR, all[0]);
  throw new Failure('Claudetrol is not running on this Mac', 'offline');
}

function ask(body) {
  const secret = readFileSync(join(DIR, 'hook-secret'), 'utf8').trim();
  const json = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      socketPath: socketPath(), method: 'POST', path: '/api/files', timeout: 60_000,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(json), 'x-claudetrol-secret': secret },
    }, (res) => {
      let s = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { s += c; });
      res.on('end', () => {
        let r;
        try { r = JSON.parse(s); } catch { return reject(new Failure('Claudetrol on this Mac is too old for file sharing: restart it', 'offline')); }
        if (r.ok) resolve(r.result);
        else reject(new Failure(r.error ?? 'failed', r.code));
      });
    });
    req.on('timeout', () => req.destroy(new Failure('Claudetrol did not answer', 'offline')));
    req.on('error', (e) => reject(e instanceof Failure ? e : new Failure(`Claudetrol is not running on this Mac (${e.code ?? e.message})`, 'offline')));
    req.end(json);
  });
}

const size = (n) => {
  const u = ['B', 'kB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1000 && i < u.length - 1) { n /= 1000; i++; }
  return `${i && n < 10 ? n.toFixed(1) : Math.round(n)} ${u[i]}`;
};
/** Names and error texts can come from another Mac: no control characters in the terminal. */
const clean = (s) => (typeof s === 'string' || typeof s === 'number' ? String(s) : '?').replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, '?');
// A listing from another Mac arrives as it was sent: any value in it may be of any type.
const day = (t) => (typeof t === 'number' && Math.abs(t) <= 8.64e15 ? new Date(t).toISOString().slice(0, 10) : '?');
const row = (host, e) => `${clean(host)}:~/${clean(e.path)}${e.dir ? '/' : ''}\t${e.dir ? 'folder' : size(typeof e.size === 'number' ? e.size : 0)}\t${day(e.mtime)}`;
const entries = (l) => (Array.isArray(l?.entries) ? l.entries.filter((e) => e && typeof e === 'object') : []);

/** "air:~/x" -> ['air', '~/x']; without a Mac, this one. */
async function target(arg, needHost) {
  const i = arg.indexOf(':');
  if (i > 0 && !arg.slice(0, i).includes('/')) return [arg.slice(0, i), arg.slice(i + 1) || '~'];
  if (needHost) throw new Failure('say which Mac: get <mac>:<path>, as printed by find', 'bad_request');
  return [(await ask({ op: 'devices' })).find((d) => d.local).id, arg];
}

async function main([cmd, ...args]) {
  if (!cmd || cmd === '-h' || cmd === '--help') return void console.log(USAGE);
  if (cmd === 'hosts') {
    for (const d of await ask({ op: 'devices' })) console.log(`${clean(d.id)}\t${d.local ? 'this Mac' : clean(d.status)}${d.error ? ` (${clean(d.error)})` : ''}`);
  } else if (cmd === 'find') {
    const i = args.indexOf('--host');
    const only = i >= 0 ? args.splice(i, 2)[1] : undefined;
    if (!args.length || (i >= 0 && !only)) throw new Failure('find what?', 'bad_request');
    const macs = (await ask({ op: 'devices' })).filter((d) => !only || d.id === only);
    if (!macs.length) throw new Failure(`no Mac named ${only}`, 'not_found');
    let found = 0;
    let unsure = false;
    const answers = await Promise.allSettled(macs.map((d) => ask({ op: 'search', host: d.id, query: args.join(' ') })));
    answers.forEach((a, n) => {
      const host = macs[n].id;
      if (a.status === 'rejected') {
        unsure = true;
        console.error(`${host}: could not search: ${clean(a.reason.message)}`);
        return;
      }
      const matches = entries(a.value);
      for (const e of matches.slice(0, 50)) console.log(row(host, e));
      found += matches.length;
      if (a.value?.partial || matches.length > 50) console.error(`${host}: there may be more matches; use a longer name`);
    });
    if (!found) throw new Failure(unsure ? 'no match on the Macs that answered' : 'no match on any Mac', unsure ? 'offline' : 'not_found');
  } else if (cmd === 'ls') {
    const [host, path] = await target(args[0] ?? '~', false);
    const l = await ask({ op: 'list', host, path });
    for (const e of entries(l)) console.log(row(host, e));
    if (l.truncated) console.error('(only the first entries are shown)');
    if (typeof l.hidden === 'number' && l.hidden > 0) console.error(`(${l.hidden} hidden or protected entries not shown)`);
  } else if (cmd === 'get') {
    if (args.length !== 1) throw new Failure('get one <mac>:<path> at a time', 'bad_request');
    const [host, path] = await target(args[0], true);
    const r = await ask({ op: 'get', host, path });
    if (r.path) return void console.log(clean(r.path)); // it was on this Mac all along
    let told = Date.now();
    for (;;) {
      const t = await ask({ op: 'transfer', transfer: r.transfer });
      if (t.state === 'done') {
        t.saved.forEach((p) => console.log(clean(p)));
        if (t.error) console.error(`claudetrol-files: not everything arrived: ${clean(t.error)}`);
        return;
      }
      if (t.state === 'failed' || t.state === 'cancelled') throw new Failure(clean(t.error ?? t.state), /Not enough room|disk is full/.test(t.error ?? '') ? 'no_space' : 'failed');
      if (Date.now() - told > 10_000 && t.bytes > 50e6) {
        told = Date.now();
        console.error(`${size(t.done)} of ${size(t.bytes)}…`);
      }
      await new Promise((f) => setTimeout(f, 300));
    }
  } else if (cmd === 'space') {
    const me = (await ask({ op: 'devices' })).find((d) => d.local).id;
    const s = await ask({ op: 'space', host: me });
    console.log(`${size(s.available)} available for received files (${size(s.used)} of ${size(s.cap)} used, ${size(s.free)} free on the disk)\n${clean(s.inbox)}`);
  } else throw Object.assign(new Failure(`unknown command: ${cmd}`, 'bad_request'), { usage: true });
}

main(process.argv.slice(2)).catch((e) => {
  console.error(`claudetrol-files: ${e.code === 'ENOENT' ? 'Claudetrol has not been set up on this Mac' : clean(e.message)}`);
  if (e.usage) console.error(`\n${USAGE}`);
  process.exitCode = e.exit ?? 1;
});
