// P16: one Mac as seen by the transfer service. This Mac is a LocalHost; another one is reached over a
// WebSocket (peers.ts, or the hub's socket in ws.ts). A transfer always runs from one FileHost to another.
import { randomUUID } from 'node:crypto';
import type {
  FileListing, FileSearch, HostRequest, IncomingRequest, JobStatus, Manifest, SpaceInfo, Ticket,
} from '@claudetrol/shared';
import { readFilesConfig, saveFilesConfig } from '../config';
import { collect, listDir, searchFiles } from './browse';
import { describeError, FilesError } from './errors';
import { createInbox, type Inbox, type Landing } from './inbox';
import { createDiscovery, type Discovery } from './localsend/discovery';
import { loadIdentity, type Identity } from './localsend/identity';
import { cleanText, lanAddresses, MODEL, VERSION, type DeviceInfo } from './localsend/protocol';
import { createReceiver, type Accepted, type Offer, type Receiver } from './localsend/receiver';
import { sendFiles, type Target } from './localsend/sender';
import type { Scope } from './scope';
import { createSpace, type Reservation, type Space } from './space';

export interface HostResults {
  'host.list': FileListing;
  'host.search': FileSearch;
  'host.space': SpaceInfo;
  'host.manifest': Manifest;
  'host.receive': Ticket;
  'host.received': { saved: string[] };
  'host.release': { error?: string };
  'host.push': { job: string };
  'host.job': JobStatus;
  'host.stop': Record<string, never>;
  'host.remove': Record<string, never>;
}
export type HostCall = <R extends HostRequest>(req: R) => Promise<HostResults[R['op']]>;

/** Ops another Mac may use over a shared hub connection (`npm run peer -- share`): reading and sending only. */
export const SHARED_OPS: ReadonlySet<HostRequest['op']> = new Set<HostRequest['op']>([
  'host.list', 'host.search', 'host.manifest', 'host.push', 'host.job', 'host.stop',
]);

/** A ticket nobody used, a finished job, and an unanswered prompt are kept this long. */
const TICKET_MS = 120_000;
const JOB_KEEP_MS = 600_000;
export const PROMPT_MS = 60_000;
const NEARBY_ACCEPT_MS = 5 * 60_000;
const TICKET_ACCEPT_MS = 30_000;

/** A transfer from a nearby device, for the transfer list. */
export interface NearbyReceive {
  id: string;
  device: string;
  names: string[];
  files: number;
  bytes: number;
  done: number;
  ended?: { error?: string; saved: string[] };
  cancel(): void;
}

export interface LocalHost {
  readonly name: string;
  readonly call: HostCall;
  start(): Promise<void>;
  stop(): Promise<void>;
  port(): number;
  fingerprint(): string;
  discovery: Pick<Discovery, 'announce' | 'devices'>;
  /** Sends to a LocalSend device; the same kind of job as host.push. */
  pushNearby(files: Manifest['files'], target: Target): string;
  requests(): IncomingRequest[];
  answer(id: string, answer: 'accept' | 'always' | 'decline'): void;
  /** Agents may only be given files that are on this Mac already or came through the inbox. */
  readonly inbox: Inbox;
  readonly scope: Scope;
}

interface TicketState {
  id: string;
  key: string;
  fingerprint: string;
  landing: Landing;
  room: Reservation;
  state: 'open' | 'active' | 'done' | 'failed';
  error?: string;
  timer: NodeJS.Timeout;
}
interface Job { status: JobStatus; abort: AbortController; session?: { id: string; host: string } }
interface Prompt { req: IncomingRequest; settle(answer: 'accept' | 'always' | 'decline' | 'gone'): void }

/** Identifies an exact set of files, whatever order they come in. */
const setKey = (files: Iterable<{ name: string; size: number }>): string =>
  JSON.stringify([...files].map((f) => [f.name, f.size]).sort());

export function createLocalHost(opts: {
  name: string;
  scope: Scope;
  inboxDir: string;
  /** The list of prompts changed, or a nearby transfer moved on. */
  onChange(): void;
  onNearby(r: NearbyReceive): void;
  log?: (m: string) => void;
  /** Tests. */
  freeBytes?: (dir: string) => Promise<number>;
  bindHost?: string;
  discover?: boolean;
}): LocalHost {
  const { name, scope } = opts;
  const log = opts.log ?? ((m: string) => console.log(`[claudetrol] ${m}`));
  const inbox = createInbox(opts.inboxDir);
  const space: Space = createSpace({
    inbox: opts.inboxDir, name, limits: readFilesConfig, ...(opts.freeBytes ? { freeBytes: opts.freeBytes } : {}),
  });
  const tickets = new Map<string, TicketState>();
  const jobs = new Map<string, Job>();
  const prompts = new Map<string, Prompt>();
  let identity: Identity;
  let receiver: Receiver;
  let discovery: Discovery | undefined;

  const info = (): DeviceInfo => ({
    alias: name, version: VERSION, deviceModel: MODEL, deviceType: 'desktop',
    fingerprint: identity.fingerprint, port: receiver.port(), protocol: 'https', download: false,
  });

  // ---------- receiving ----------

  function dropTicket(t: TicketState): void {
    clearTimeout(t.timer);
    tickets.delete(t.id);
    receiver.endSession(t.landing, 'cancelled');
    t.room.release();
  }

  async function decide(offer: Offer): Promise<Accepted | { status: number; message: string }> {
    const key = setKey([...offer.files.values()].map((f) => ({ name: f.fileName, size: f.size })));
    const ticket = [...tickets.values()].find((t) => t.state === 'open' && t.fingerprint === offer.fingerprint && t.key === key);
    if (ticket) {
      ticket.state = 'active';
      clearTimeout(ticket.timer);
      return {
        landing: ticket.landing,
        onProgress: (n) => ticket.room.arrived(n),
        onEnd(error) {
          ticket.state = error === undefined ? 'done' : 'failed';
          if (error !== undefined) ticket.error = error;
          ticket.room.release();
          ticket.timer = setTimeout(() => tickets.delete(ticket.id), TICKET_MS).unref();
        },
      };
    }
    return decideNearby(offer);
  }

  async function decideNearby(offer: Offer): Promise<Accepted | { status: number; message: string }> {
    const files = [...offer.files.values()];
    const device = offer.info.alias;
    if (files.length === 1 && files[0]!.preview !== undefined && files[0]!.fileType.startsWith('text')) {
      return { status: 403, message: 'Text messages are not supported, send a file' };
    }
    if (!readFilesConfig().trusted.some((t) => t.fingerprint === offer.fingerprint)) {
      if (prompts.size) return { status: 409, message: 'Blocked by another session' };
      const answer = await ask(offer, files.map((f) => f.fileName));
      if (answer === 'gone' || answer === 'decline') return { status: 403, message: 'Rejected' };
      if (answer === 'always') {
        const { trusted } = readFilesConfig();
        saveFilesConfig({ trusted: [...trusted.filter((t) => t.fingerprint !== offer.fingerprint), { fingerprint: offer.fingerprint, name: device }] });
      }
    }
    let room: Reservation;
    try {
      room = await space.reserve(offer.bytes);
    } catch (err) {
      const { error } = describeError(err);
      opts.onNearby({ id: randomUUID(), device, names: files.map((f) => f.fileName), files: files.length, bytes: offer.bytes, done: 0, ended: { error, saved: [] }, cancel() {} });
      return { status: 507, message: 'Not enough space' };
    }
    const landing = inbox.landing(device);
    const r: NearbyReceive = {
      id: randomUUID(), device, names: files.map((f) => f.fileName), files: files.length, bytes: offer.bytes, done: 0,
      cancel: () => receiver.endSession(landing, 'cancelled'),
    };
    opts.onNearby(r);
    return {
      landing,
      onProgress(n) { r.done += n; room.arrived(n); opts.onChange(); },
      onEnd(error) {
        room.release();
        r.ended = { saved: landing.saved(), ...(error !== undefined ? { error } : {}) };
        opts.onChange();
      },
    };
  }

  function ask(offer: Offer, names: string[]): Promise<'accept' | 'always' | 'decline' | 'gone'> {
    return new Promise((resolve) => {
      const id = randomUUID();
      const settle: Prompt['settle'] = (a) => {
        if (!prompts.delete(id)) return;
        clearTimeout(timer);
        opts.onChange();
        resolve(a);
      };
      const timer = setTimeout(() => settle('gone'), PROMPT_MS).unref();
      offer.signal.addEventListener('abort', () => settle('gone'), { once: true });
      prompts.set(id, {
        settle,
        req: {
          id, host: name, device: offer.info.alias, names: names.slice(0, 5).map((n) => cleanText(n, 120)),
          files: names.length, bytes: offer.bytes, expiresAt: Date.now() + PROMPT_MS,
        },
      });
      opts.onChange();
    });
  }

  // ---------- sending ----------

  function push(files: Manifest['files'], target: Target, acceptMs: number): string {
    const id = randomUUID();
    const job: Job = { status: { state: 'waiting', done: 0 }, abort: new AbortController() };
    jobs.set(id, job);
    sendFiles({
      identity, info: info(), target, scope, files, acceptMs, signal: job.abort.signal,
      onProgress: (n) => { job.status.done += n; },
      onAccepted: (sid, host) => { job.status.state = 'sending'; job.session = { id: sid, host }; },
    }).then(
      () => { job.status.state = 'done'; },
      (err: unknown) => {
        if (job.abort.signal.aborted) job.status = { ...job.status, state: 'cancelled', error: String(job.abort.signal.reason) };
        else job.status = { ...job.status, state: 'failed', error: describeError(err).error };
      },
    ).finally(() => setTimeout(() => jobs.delete(id), JOB_KEEP_MS).unref());
    return id;
  }

  const ops: { [K in HostRequest['op']]: (r: Extract<HostRequest, { op: K }>) => Promise<HostResults[K]> } = {
    'host.list': (r) => listDir(scope, r.path),
    'host.search': (r) => searchFiles(scope, r.query),
    'host.space': () => space.info(),
    'host.manifest': async (r) => ({ ...(await collect(scope, r.paths)), fingerprint: identity.fingerprint }),
    async 'host.receive'(r) {
      const room = await space.reserve(r.files.reduce((n, f) => n + f.size, 0));
      const t: TicketState = {
        id: randomUUID(), key: setKey(r.files), fingerprint: r.fingerprint, landing: inbox.landing(r.from), room, state: 'open',
        timer: setTimeout(() => dropTicket(t), TICKET_MS).unref(),
      };
      tickets.set(t.id, t);
      return { id: t.id, addresses: lanAddresses(), port: receiver.port(), fingerprint: identity.fingerprint };
    },
    async 'host.received'(r) {
      const t = tickets.get(r.ticket);
      if (t?.state !== 'done') throw new FilesError('failed', t?.error ?? 'the transfer did not finish');
      return { saved: t.landing.saved() };
    },
    async 'host.release'(r) {
      const t = tickets.get(r.ticket);
      if (!t) return {};
      const { error } = t;
      dropTicket(t);
      return error !== undefined ? { error } : {};
    },
    'host.push': async (r) => ({ job: push(r.files, r.ticket, TICKET_ACCEPT_MS) }),
    async 'host.job'(r) {
      const j = jobs.get(r.job);
      if (!j) throw new FilesError('failed', 'the sending server was restarted');
      return j.status;
    },
    async 'host.stop'(r) {
      jobs.get(r.job)?.abort.abort('cancelled');
      return {};
    },
    async 'host.remove'(r) {
      if (r.path.startsWith('/') || r.path.split('/').includes('..')) throw new FilesError('denied', 'only received files can be deleted here');
      await inbox.remove(`${scope.root}/${r.path}`);
      return {};
    },
  };

  return {
    name, inbox, scope,
    call: ((r: HostRequest) => (ops[r.op] as (x: HostRequest) => Promise<unknown>)(r)) as HostCall,
    async start() {
      identity = await loadIdentity();
      receiver = createReceiver({
        identity, info, decide,
        onRegister: (i, ip) => discovery?.seen(i, ip),
        onCancel(sessionId, ip) {
          for (const j of jobs.values()) {
            if (j.session?.id === sessionId && j.session.host === ip) j.abort.abort('cancelled on the other device');
          }
        },
      });
      await inbox.clean();
      const wanted = readFilesConfig().port;
      const port = await receiver.listen(wanted, opts.bindHost);
      if (port !== wanted && wanted !== 0) log(`files: port ${wanted} is taken (is the LocalSend app open?), using ${port}`);
      if (opts.discover !== false) {
        discovery = createDiscovery({ identity, info, log });
        await discovery.start();
        discovery.announce();
      }
    },
    async stop() {
      for (const p of [...prompts.values()]) p.settle('gone');
      for (const j of jobs.values()) j.abort.abort('the server is stopping');
      discovery?.stop();
      await receiver?.close();
    },
    port: () => receiver.port(),
    fingerprint: () => identity.fingerprint,
    discovery: { announce: () => discovery?.announce(), devices: () => discovery?.devices() ?? [] },
    pushNearby: (files, target) => push(files, target, NEARBY_ACCEPT_MS),
    requests: () => [...prompts.values()].map((p) => p.req),
    answer(id, answer) {
      const p = prompts.get(id);
      if (!p) throw new FilesError('not_found', 'that request is no longer open');
      p.settle(answer);
    },
  };
}
