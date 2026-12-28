// P16: what the app and agents talk to. Knows every Mac and nearby device, and runs transfers between them.
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type {
  FileDevice, FilesRequest, HostRequest, IncomingRequest, ManifestFile, SpaceInfo, Ticket, Transfer, TransferCheck, TransfersMsg,
} from '@claudetrol/shared';
import { describeError, FilesError } from './errors';
import { SHARED_OPS, type HostCall, type LocalHost, type NearbyReceive } from './host';
import { cleanText } from './localsend/protocol';
import { capSaved, parseJob, parseJobStatus, parseManifest, parseReceived, parseRelease, parseSpace, parseTicket } from './parse';
import { spaceProblem } from './space';

const KEEP = 50;
/** Most transfers and prompts shown from one other Mac (F65). */
const REMOTE_KEEP = 20;
const REMOTE_REQUESTS = 4;
/** Sends running at once for shared peers: fewer than host.ts allows in all, so this Mac's own still start (F83). */
const SHARED_JOBS = 8;
const EMIT_MS = 500;
const POLL_MS = 400;
/** A Mac that can't be asked how far it is for this long has lost the transfer. */
const LOST_MS = 20_000;

/** Another Mac: a peer this server connects to, or a hub that connected here and shares its files. */
export interface RemoteHost {
  readonly name: string;
  /** A peer from peers.json, as opposed to a hub that connected to us. */
  readonly direct?: boolean;
  device(): Pick<FileDevice, 'status' | 'error' | 'readOnly'>;
  call: HostCall;
  /** Its own transfers and prompts, to show alongside ours. */
  transfers?(): TransfersMsg | undefined;
  /** Passes on `cancel` and `answer` for something from transfers(). */
  request?(req: FilesRequest): Promise<unknown>;
}

export interface FilesService extends EventEmitter {
  /** From the app. */
  handle(req: FilesRequest): Promise<unknown>;
  /** From another Mac's server, about this Mac. `shared`: over a hub connection, so reading ops only. */
  handleHost(req: HostRequest, shared?: boolean): Promise<unknown>;
  /** From an agent on this Mac, over the private socket. */
  handleAgent(req: AgentRequest): Promise<unknown>;
  addRemote(h: RemoteHost): void;
  removeRemote(h: RemoteHost): void;
  /** A nearby device started sending here, or was refused for lack of space. */
  nearbyReceive(r: NearbyReceive): void;
  /** Something in a remote's status or transfers changed. */
  touched(): void;
  snapshot(): TransfersMsg;
  stop(): Promise<void>;
}

/** Agents can look and fetch. They can't send elsewhere, delete, or answer prompts. */
export type AgentRequest =
  | Extract<FilesRequest, { op: 'devices' | 'list' | 'search' | 'space' }>
  | { op: 'get'; host: string; path: string }
  | { op: 'transfer'; transfer: string };

interface Running extends Transfer { cancel?: () => void }

export function titleOf(names: string[]): string {
  const tops = [...new Set(names.map((n) => n.split('/')[0]!))];
  const first = cleanText(tops[0] ?? '', 120) || 'files'; // a name is its sender's text (F55)
  return tops.length > 1 ? `${first} and ${tops.length - 1} more` : first;
}

/** A Mac's answer is data (F60, F62): checked before anything here uses or keeps it. */
async function ask<T>(mac: { name: string; call: HostCall }, req: HostRequest, parse: (v: unknown) => T | undefined): Promise<T> {
  const answer = parse(await mac.call(req));
  if (answer === undefined) throw new FilesError('failed', `${mac.name} sent an answer this Mac can't use`);
  return answer;
}

export function createFilesService(local: LocalHost): FilesService {
  const ee = new EventEmitter() as FilesService;
  const remotes = new Map<string, RemoteHost>();
  let list: Running[] = []; // newest first
  const nearby = new Map<string, NearbyReceive>();
  /** Per destination: the end of its queue. */
  const queues = new Map<string, Promise<void>>();
  let emitTimer: NodeJS.Timeout | undefined;
  let last = '';

  function changed(): void {
    emitTimer ??= setTimeout(() => {
      emitTimer = undefined;
      try {
        const snap = snapshot();
        const json = JSON.stringify(snap);
        if (json === last) return; // also what stops two Macs that list each other from echoing
        last = json;
        ee.emit('transfers', snap);
      } catch (err) {
        // Nothing catches a throw from a timer: the server would end (F80).
        console.warn(`[claudetrol] files: couldn't send the transfer list (${describeError(err).error})`);
      }
    }, EMIT_MS).unref();
  }

  function snapshot(): TransfersMsg {
    for (const r of nearby.values()) syncNearby(r);
    const transfers: Transfer[] = list.map(({ cancel: _c, ...t }) => t);
    const requests: IncomingRequest[] = local.requests();
    for (const h of remotes.values()) {
      const m = h.transfers?.();
      if (!m) continue;
      // Only what that Mac runs itself, under the names used here.
      const label = (n: string): string => (n === m.self ? h.name : n);
      // Running ones first, so a long history can't push them out.
      const theirs = m.transfers.filter((t) => !t.id.includes(':'))
        .sort((a, b) => Number(a.endedAt !== undefined) - Number(b.endedAt !== undefined)).slice(0, REMOTE_KEEP);
      for (const t of theirs) transfers.push({ ...t, id: `${h.name}:${t.id}`, from: label(t.from), to: label(t.to) });
      for (const r of m.requests.filter((r) => !r.id.includes(':')).slice(0, REMOTE_REQUESTS)) requests.push({ ...r, id: `${h.name}:${r.id}`, host: h.name });
    }
    transfers.sort((a, b) => b.startedAt - a.startedAt);
    // Ours that are still running always stay, whatever start times another Mac claims (F65).
    const ours = new Set(list.filter((t) => t.endedAt === undefined).map((t) => t.id));
    let room = KEEP - ours.size;
    const shown = transfers.filter((t) => ours.has(t.id) || room-- > 0)
      .map((t) => (t.saved ? { ...t, saved: capSaved(t.saved) } : t));
    return { t: 'transfers', self: local.name, transfers: shown, requests };
  }

  function syncNearby(r: NearbyReceive): void {
    const t = list.find((x) => x.id === r.id);
    if (!t) return void nearby.delete(r.id);
    t.done = r.done;
    if (!r.ended) return;
    nearby.delete(r.id);
    const { error } = r.ended;
    finish(t, error === undefined ? 'done' : error === 'cancelled' || error === 'cancelled by the sender' ? 'cancelled' : 'failed', error);
    t.saved = r.ended.saved;
  }

  function add(t: Running): Running {
    list = [t, ...list];
    if (list.length > KEEP) list = list.filter((x, i) => i < KEEP || x.endedAt === undefined);
    changed();
    return t;
  }

  function finish(t: Running, state: 'done' | 'failed' | 'cancelled', error?: string): void {
    t.state = state;
    t.endedAt = Date.now();
    delete t.cancel;
    if (state === 'done' && error === undefined) t.done = t.bytes; // with a note, `done` stays at what was sent
    else if (error !== undefined) t.error = cleanText(error, 500); // may be the other side's words (F55)
    changed();
  }

  // ---------- who's who ----------

  function devices(): FileDevice[] {
    local.discovery.announce();
    return [
      { id: local.name, name: local.name, kind: 'mac', local: true, status: 'online' },
      ...[...remotes.values()].map((h): FileDevice => ({ id: h.name, name: h.name, kind: 'mac', ...h.device() })),
      ...local.discovery.devices().map((d): FileDevice => ({ id: `near:${d.fingerprint}`, name: d.name, kind: 'nearby', status: 'online' })),
    ];
  }

  function mac(id: string): { name: string; call: HostCall; readOnly?: boolean } {
    if (id === local.name) return local;
    const h = remotes.get(id);
    if (!h) throw new FilesError('not_found', `no Mac named ${id}`);
    const d = h.device();
    if (d.status === 'unsupported') throw new FilesError('unsupported', d.error ?? `file sharing is off on ${id}`);
    if (d.status !== 'online') throw new FilesError('offline', `${id} is offline`);
    return { name: h.name, call: h.call, ...(d.readOnly ? { readOnly: true } : {}) };
  }

  function nearbyTarget(id: string): { name: string; target: { addresses: string[]; port: number; fingerprint: string } } {
    const d = local.discovery.devices().find((x) => `near:${x.fingerprint}` === id);
    if (!d) throw new FilesError('offline', 'that device is no longer nearby: open LocalSend on it');
    return { name: d.name, target: { addresses: [d.ip], port: d.port, fingerprint: d.fingerprint } };
  }

  function destination(id: string): { name: string; readOnly?: boolean } {
    const d = id.startsWith('near:') ? nearbyTarget(id) : mac(id);
    if ('readOnly' in d && d.readOnly) throw new FilesError('denied', `${id} shares its files with this Mac but doesn't take any`);
    return d;
  }

  // ---------- transfers ----------

  async function plan(from: string, paths: string[], to: string) {
    if (from === to) throw new FilesError('bad_request', 'the files are already there');
    const dest = destination(to);
    const manifest = await ask(mac(from), { op: 'host.manifest', paths }, parseManifest);
    const space: SpaceInfo | undefined = to.startsWith('near:') ? undefined : await ask(mac(to), { op: 'host.space' }, parseSpace);
    const reason = space && spaceProblem(space, manifest.bytes, dest.name);
    return { dest, manifest, space, reason };
  }

  async function check(from: string, paths: string[], to: string): Promise<TransferCheck> {
    const { manifest, space, reason } = await plan(from, paths, to);
    return {
      files: manifest.files.length, bytes: manifest.bytes, skipped: manifest.skipped, fits: reason === undefined,
      ...(reason !== undefined ? { reason } : {}), ...(space ? { space } : {}),
    };
  }

  async function send(from: string, paths: string[], to: string, by: Transfer['by']): Promise<Transfer> {
    const { dest, manifest, reason } = await plan(from, paths, to);
    if (reason !== undefined) throw new FilesError('no_space', reason);
    if (to.startsWith('near:') && from !== local.name) {
      throw new FilesError('unsupported', `only ${local.name} can send to nearby devices: send the files there first`);
    }
    const stop = new AbortController();
    const t = add({
      id: randomUUID(), from, to: dest.name, title: titleOf(manifest.files.map((f) => f.name)), files: manifest.files.length,
      bytes: manifest.bytes, done: 0, state: 'queued', by, startedAt: Date.now(), cancel: () => stop.abort(),
    });
    const turn = (queues.get(to) ?? Promise.resolve()).then(() => run(t, from, to, manifest.files, manifest.fingerprint, stop.signal));
    queues.set(to, turn);
    void turn.then(() => { if (queues.get(to) === turn) queues.delete(to); });
    return t;
  }

  /** Never rejects: the outcome is in `t`. */
  async function run(t: Running, from: string, to: string, files: ManifestFile[], fingerprint: string, signal: AbortSignal): Promise<void> {
    let ticket: Ticket | undefined;
    let error: string | undefined;
    try {
      if (signal.aborted) return finish(t, 'cancelled');
      t.state = 'waiting';
      changed();
      let job: string;
      if (to.startsWith('near:')) job = local.pushNearby(files, nearbyTarget(to).target);
      else {
        ticket = await ask(mac(to), { op: 'host.receive', from, fingerprint, files: files.map(({ name, size }) => ({ name, size })) }, parseTicket);
        ({ job } = await ask(mac(from), { op: 'host.push', files, ticket }, parseJob));
      }
      const note = await follow(t, from, job, signal);
      if (ticket) {
        t.saved = (await ask(mac(to), { op: 'host.received', ticket: ticket.id }, parseReceived)).saved;
        ticket = undefined;
      }
      return finish(t, 'done', note);
    } catch (err) {
      error = describeError(err).error;
    }
    // Cancelled just as the last byte arrived: the files are there, so say so.
    if (ticket && signal.aborted) {
      const got = parseReceived(await mac0(to)?.call({ op: 'host.received', ticket: ticket.id }).catch(() => undefined));
      if (got) {
        t.saved = got.saved;
        return finish(t, 'done');
      }
    }
    // The receiving side knows best why it stopped (disk full, say); the sender only sees a broken connection.
    const why = ticket ? parseRelease(await mac0(to)?.call({ op: 'host.release', ticket: ticket.id }).catch(() => undefined)) : undefined;
    if (signal.aborted) finish(t, 'cancelled');
    else finish(t, 'failed', why?.error ?? error);
  }

  function mac0(id: string): { call: HostCall } | undefined {
    try { return mac(id); } catch { return undefined; }
  }

  /** Waits for the job to finish. A done one may come with a note: the receiver took only some of the files (F56). */
  async function follow(t: Running, from: string, job: string, signal: AbortSignal): Promise<string | undefined> {
    let heard = Date.now();
    let wake = (): void => {};
    const stop = (): void => {
      void mac0(from)?.call({ op: 'host.stop', job }).catch(() => {}).then(() => wake());
    };
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
    for (;;) {
      let s;
      try {
        s = await ask(mac(from), { op: 'host.job', job }, parseJobStatus);
        heard = Date.now();
      } catch (err) {
        if (signal.aborted) throw err;
        if (!(err instanceof FilesError && err.code === 'offline') || Date.now() - heard > LOST_MS) throw err;
      }
      if (s) {
        if (s.done !== t.done || (s.state === 'sending' && t.state !== 'sending')) {
          t.done = Math.min(s.done, t.bytes);
          if (s.state === 'sending') t.state = 'sending';
          changed();
        }
        if (s.state === 'done') return s.error;
        if (s.state === 'failed' || s.state === 'cancelled') throw new FilesError('failed', s.error ?? s.state);
      }
      await new Promise<void>((r) => {
        const timer = setTimeout(r, POLL_MS);
        wake = () => { clearTimeout(timer); r(); };
      });
    }
  }

  /** `air:<id>`: something another Mac lists; pass it on. */
  function owner(id: string): { remote: RemoteHost; id: string } | undefined {
    const i = id.indexOf(':');
    const remote = i > 0 ? remotes.get(id.slice(0, i)) : undefined;
    return remote?.request ? { remote, id: id.slice(i + 1) } : undefined;
  }

  async function handle(req: FilesRequest): Promise<unknown> {
    switch (req.op) {
      case 'devices': return devices();
      case 'list': return mac(req.host).call({ op: 'host.list', path: req.path });
      case 'search': return mac(req.host).call({ op: 'host.search', query: req.query });
      case 'space': return mac(req.host).call({ op: 'host.space' });
      case 'remove': return mac(req.host).call({ op: 'host.remove', path: req.path });
      case 'check': return check(req.from, req.paths, req.to);
      case 'send': return { transfer: (await send(req.from, req.paths, req.to, 'panel')).id };
      case 'cancel': {
        const o = owner(req.transfer);
        if (o) return o.remote.request!({ op: 'cancel', transfer: o.id });
        const t = list.find((x) => x.id === req.transfer);
        if (!t) throw new FilesError('not_found', 'no such transfer');
        t.cancel?.();
        return {};
      }
      case 'answer': {
        const o = owner(req.request);
        if (o) return o.remote.request!({ ...req, request: o.id });
        local.answer(req.request, req.answer);
        return {};
      }
    }
  }

  const sharedJobs = new Set<string>();
  let sharedStarting = 0;
  async function sharedPush(req: Extract<HostRequest, { op: 'host.push' }>): Promise<unknown> {
    for (const job of [...sharedJobs]) {
      const s = await local.call({ op: 'host.job', job }).catch(() => undefined);
      if (s?.state !== 'waiting' && s?.state !== 'sending') sharedJobs.delete(job);
    }
    if (sharedJobs.size + sharedStarting >= SHARED_JOBS) throw new FilesError('failed', 'too many transfers are running: try again when one ends');
    sharedStarting++;
    try {
      const started = await local.call(req);
      sharedJobs.add(started.job);
      return started;
    } finally {
      sharedStarting--;
    }
  }

  /** "~/x", "/Users/me/x" or "x" as a home-relative path on the given Mac. */
  function agentPath(host: string, p: string): string {
    if (p === '~') return '';
    if (p.startsWith('~/')) return p.slice(2);
    if (!p.startsWith('/')) return p;
    const rel = host === local.name ? local.scope.relative(p) : /^\/Users\/[^/]+(?:\/(.*))?$/.exec(p)?.[1] ?? undefined;
    if (rel === undefined) throw new FilesError('denied', 'only files in the home folder are shared');
    return rel;
  }

  Object.assign(ee, {
    handle,
    async handleHost(req: HostRequest, shared = false) {
      if (shared && !SHARED_OPS.has(req.op)) throw new FilesError('denied', `${local.name} only shares its files for reading`);
      return shared && req.op === 'host.push' ? sharedPush(req) : local.call(req);
    },
    async handleAgent(req: AgentRequest) {
      switch (req.op) {
        case 'devices': return devices().filter((d) => d.kind === 'mac');
        case 'list': return handle({ ...req, path: agentPath(req.host, req.path) });
        case 'search': case 'space': return handle(req);
        case 'get': {
          const rel = agentPath(req.host, req.path);
          if (req.host === local.name) return { path: path.join(local.scope.root, (await local.scope.resolve(rel)).rel) };
          return { transfer: (await send(req.host, [rel], local.name, 'agent')).id };
        }
        case 'transfer': {
          const t = list.find((x) => x.id === req.transfer);
          if (!t) throw new FilesError('not_found', 'no such transfer');
          const { cancel: _c, ...rest } = t;
          return rest;
        }
      }
    },
    addRemote(h: RemoteHost) {
      if (h.name === local.name || remotes.get(h.name)?.direct) return; // a direct peer wins over a shared connection
      remotes.set(h.name, h);
      changed();
    },
    removeRemote(h: RemoteHost) {
      if (remotes.get(h.name) === h) remotes.delete(h.name);
      changed();
    },
    touched: changed,
    snapshot,
    async stop() {
      clearTimeout(emitTimer);
      for (const t of list) t.cancel?.();
      await local.stop();
    },
    nearbyReceive(r: NearbyReceive) {
      nearby.set(r.id, r);
      add({
        id: r.id, from: r.device, to: local.name, title: titleOf(r.names), files: r.files, bytes: r.bytes, done: 0,
        state: 'sending', by: 'nearby', startedAt: Date.now(), cancel: r.cancel,
      });
    },
  });
  return ee;
}
