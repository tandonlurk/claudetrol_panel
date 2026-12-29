// "Add a Mac" (P20): two Macs on one network find each other, show the same six digits, and once both people said yes
// share a secret that lets one sign in to the other from anywhere. Everything here is reachable by whoever is on the
// network, but only while the screen is open. The arithmetic is in pairing-crypto.ts, the messages in PROTOCOL.md P20.
import { randomBytes } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { PairState } from '@claudetrol/shared';
import { normalizePeerUrl } from '../config';
import { cleanText, plainIp } from '../files/localsend/protocol';
import { onLocalSubnet } from '../multicast';
import { createFinder, MAX_NAME, type Finder, type FinderOptions, type FoundMac } from './discovery';
import { commitment, KEY_BYTES, newKeyPair, NONCE_BYTES, same, session, type KeyPair, type Session } from './pairing-crypto';
import type { Address, Pairing, PairingOptions } from './types';

const VERSION = 1;
const MAX_BODY_BYTES = 4096;
const MAX_CONNECTIONS = 32;
const MAX_CONNECTIONS_PER_IP = 4;
/** What an address waits after its 1st, 2nd, … attempt that came to nothing. */
const COOLDOWN_MS = [3000, 10_000, 30_000, 120_000, 300_000];
const FORGET_COOLDOWN_MS = 15 * 60_000;
const MAX_COOLDOWNS = 256;

const TIMING = {
  /** How long one open() lasts. */
  openMs: 5 * 60_000,
  /** For the people to compare the codes. */
  peopleMs: 2 * 60_000,
  /** For one answer of the other Mac. */
  stepMs: 5000,
  /** Without a word from the other Mac in the middle of an attempt. */
  silenceMs: 10_000,
  pollMs: 700,
  /** How long the listener outlives an attempt, to tell the other Mac how it ended. */
  lingerMs: 2000,
  /** After somebody here refused: a moment without new questions from anyone. */
  quietMs: 3000,
};

/** For tests: other times, a finder without multicast, and callers from 127.0.0.1. */
export interface PairingInternals {
  timing?: Partial<typeof TIMING>;
  find?: (o: FinderOptions) => Finder;
  isLocal?: (ip: string) => boolean;
}

type Raw = Record<string, unknown>;
/** Why it ended, as one Mac tells the other. */
type Why = 'refused' | 'cancelled' | 'timeout' | 'closed' | 'failed';
/** Why it never began. */
type Refusal = 'busy' | 'crossed' | 'wait' | 'no-tunnel' | 'version' | 'closed' | 'bad' | 'gone';

const WHYS: ReadonlySet<unknown> = new Set<Why>(['refused', 'cancelled', 'timeout', 'closed', 'failed']);

const NO_TUNNEL_HERE = 'This Mac has no tunnel yet. Wait until its QR code shows, then try again.';
const TAMPERED = 'Something on this network interfered, so nothing was added. Try again, or use another network.';

/** `other` refused to begin. */
function refusalText(code: unknown, other: string, seconds: unknown): string {
  switch (code as Refusal) {
    case 'busy': return `${other} is busy with another Mac. Try again in a moment.`;
    case 'crossed': return `${other} was adding this Mac at the same moment. Tap Add on one of them only.`;
    case 'wait': {
      const s = typeof seconds === 'number' && Number.isFinite(seconds) ? Math.min(600, Math.max(1, Math.ceil(seconds))) : 5;
      return `${other} needs a short pause before it can be asked again. Try again in ${s < 90 ? `${s} second${s === 1 ? '' : 's'}` : `${Math.ceil(s / 60)} minutes`}.`;
    }
    case 'no-tunnel': return `${other} has no tunnel yet. Wait until its QR code shows, then try again.`;
    case 'version': return `${other} runs another version of Claudetrol. Update both Macs, then try again.`;
    case 'closed': return `“Add a Mac” isn’t open on ${other} any more. Open it there and try again.`;
    case 'gone': return `It was ended on ${other}, so nothing was added. Try again.`;
    default: return `${other} didn’t understand this Mac. Update Claudetrol on both, then try again.`;
  }
}

/** `other` ended it. */
function endText(why: Why, other: string): string {
  switch (why) {
    case 'refused': return `${other} didn’t allow it, so nothing was added.`;
    case 'cancelled': return `It was cancelled on ${other}, so nothing was added. If the codes differed, try another network.`;
    case 'timeout': return `Nobody answered on ${other} in time. Try again.`;
    case 'closed': return `“Add a Mac” was closed on ${other}. Open it there and try again.`;
    case 'failed': return `${other} couldn’t finish, so it wasn’t added. Try again.`;
  }
}

class PairError extends Error {}
/** No answer: worth another try. */
class Unreachable extends Error {}

interface Attempt {
  role: 'adding' | 'added';
  /** `hello`: an incoming one that nobody is shown yet. */
  step: 'hello' | 'connecting' | 'compare' | 'waiting';
  ip: string;
  /** The other Mac's name: from the exchange once there is one, so the digits vouch for it. */
  mac: string;
  session?: Session;
  /** The person here said yes. */
  yes: boolean;
  /** onPaired was called and went well: too late to take it back. */
  saved: boolean;
  /** Stops whatever waits for the other Mac. */
  abort: AbortController;
  /** People's time, or a machine step's. */
  deadline?: NodeJS.Timeout;
}
interface Outgoing extends Attempt { role: 'adding'; port: number; id?: string; sent: number; /** Ends the pause between two polls. */ poke?: () => void }
interface Incoming extends Attempt {
  role: 'added';
  id: string;
  keys: KeyPair;
  nonce: Buffer;
  theirName: string;
  theirKey: Buffer;
  received: number;
  theirs?: Address;
  silence?: NodeJS.Timeout;
}
/** An incoming attempt that ended here, until the other Mac has heard so. */
interface Ended { ip: string; session: Session; received: number; why: Why }

/** One stretch of being open: a new id, listener and finder each time. */
interface Room {
  server: http.Server;
  finder?: Finder;
  ended: Map<string, Ended>;
  /** No new attempts; the listener goes once everyone was told. */
  closing: boolean;
}

export function createPairing(opts: PairingOptions, internals: PairingInternals = {}): Pairing {
  const timing = { ...TIMING, ...internals.timing };
  const isLocal = internals.isLocal ?? onLocalSubnet;
  const log = opts.log ?? (() => {});
  const myName = cleanText(opts.name, MAX_NAME) || 'Mac';

  let room: Room | undefined;
  let closesAt = 0; // 0: closed
  let closeTimer: NodeJS.Timeout | undefined;
  let opening: Promise<void> | undefined;
  let attempt: Outgoing | Incoming | undefined;
  /** How the last attempt ended, until the next open(). */
  let result: { step: 'done' | 'failed'; role: Attempt['role']; mac: string; error?: string } | undefined;
  let quietUntil = 0;
  const cooldowns = new Map<string, { count: number; at: number }>();
  const listeners = new Set<() => void>();
  let shown = '';

  // ---------- what the screen shows ----------

  function state(): PairState | undefined {
    if (!closesAt) return undefined;
    const closesIn = Math.max(0, closesAt - Date.now());
    const found = (room?.finder?.list() ?? []).map(({ id, name }) => ({ id, name }));
    const blocked = room?.finder?.blocked() ? { blocked: true } : {};
    if (result) return { ...result, found: [], closesIn };
    const a = attempt;
    if (!a || a.step === 'hello') return { step: 'looking', found, ...blocked, closesIn };
    return { step: a.step, role: a.role, mac: a.mac, ...(a.session ? { code: a.session.code } : {}), found, ...blocked, closesIn };
  }

  function changed(): void {
    const s = state();
    const now = JSON.stringify(s && { ...s, closesIn: 0 });
    if (now === shown) return;
    shown = now;
    for (const l of [...listeners]) l();
  }

  // ---------- being open ----------

  function newRoom(): Promise<Room> {
    return new Promise((resolve, reject) => {
      const server = http.createServer({ maxHeaderSize: 8192, headersTimeout: timing.stepMs, requestTimeout: timing.stepMs, connectionsCheckingInterval: 1000 });
      const r: Room = { server, ended: new Map(), closing: false };
      const perIp = new Map<string, number>();
      server.maxConnections = MAX_CONNECTIONS;
      server.on('connection', (sock) => {
        const ip = plainIp(sock.remoteAddress);
        const n = (perIp.get(ip) ?? 0) + 1;
        if (!isLocal(ip) || n > MAX_CONNECTIONS_PER_IP) return void sock.destroy();
        perIp.set(ip, n);
        sock.on('close', () => { if (perIp.get(ip) === 1) perIp.delete(ip); else perIp.set(ip, (perIp.get(ip) ?? 1) - 1); });
      });
      server.on('request', (req, res) => void answer(r, req, res));
      server.once('error', reject);
      // IPv4 only, like the multicast group that names this port.
      server.listen(0, '0.0.0.0', () => {
        server.unref();
        const { port } = server.address() as AddressInfo;
        r.finder = (internals.find ?? createFinder)({ id: randomBytes(16).toString('hex'), name: myName, port, onChange: changed });
        resolve(r);
      });
    });
  }

  /** Off the list now, and off the network as soon as the other Mac has heard how it ended. */
  function leave(r: Room): void {
    if (room === r) room = undefined;
    if (r.closing) return;
    r.closing = true;
    r.finder?.stop();
    const started = Date.now();
    const check = (): void => {
      if (r.ended.size && Date.now() - started < timing.lingerMs) return void setTimeout(check, 50).unref();
      r.server.close();
      // An answer that is being written still gets out.
      setTimeout(() => r.server.closeAllConnections(), 250).unref();
    };
    check();
  }

  function finish(step: 'done' | 'failed', a: Attempt, error?: string): void {
    if (attempt !== a) return;
    end(a);
    log(`pairing: ${step === 'done' ? `${a.role === 'adding' ? 'added' : 'was added by'} ${a.mac}` : `${a.mac}: ${error}`}`);
    result = { step, role: a.role, mac: a.mac, ...(error !== undefined ? { error } : {}) };
    if (room) leave(room);
    changed();
  }

  function end(a: Attempt): void {
    a.abort.abort();
    clearTimeout(a.deadline);
    if ('silence' in a) clearTimeout(a.silence as NodeJS.Timeout);
    if (attempt === a) attempt = undefined;
  }

  function open(): Promise<void> {
    closesAt = Date.now() + timing.openMs;
    clearTimeout(closeTimer);
    closeTimer = setTimeout(close, timing.openMs).unref();
    if (room && !result) return Promise.resolve();
    result = undefined;
    opening ??= newRoom().then((r) => {
      if (closesAt) room = r;
      else leave(r); // closed in the meantime
      changed();
    }, (err: unknown) => {
      log(`pairing: couldn't listen (${err instanceof Error ? err.message : String(err)})`);
      close();
      throw new Error('Couldn’t start looking for Macs. Try again.');
    }).finally(() => { opening = undefined; });
    return opening;
  }

  function close(): void {
    closesAt = 0;
    clearTimeout(closeTimer);
    if (attempt) stopHere(attempt, 'closed');
    result = undefined;
    if (room) leave(room);
    changed();
  }

  /** This side ends a running attempt, and the other Mac gets to hear why. */
  function stopHere(a: Outgoing | Incoming, why: Why): void {
    if (a.role === 'added') {
      const r = room;
      if (a.session && r) {
        r.ended.set(a.id, { ip: a.ip, session: a.session, received: a.received, why });
        setTimeout(() => r.ended.delete(a.id), timing.silenceMs).unref();
      }
      if (why !== 'closed') coolDown(a.ip);
    } else if (a.session && a.id !== undefined) {
      const box = a.session.seal({ n: ++a.sent, say: 'no', why });
      post(a, '/pair/say', { attempt: a.id, box }, AbortSignal.timeout(timing.lingerMs)).catch(() => {}); // best effort
    }
    end(a);
  }

  // ---------- the Mac that asks ----------

  /** One request to the other Mac's listener. Rejects with Unreachable, or a PairError that says why it was refused. */
  function post(to: { ip: string; port: number; mac: string }, path: string, body: object, signal: AbortSignal): Promise<Raw> {
    return new Promise((resolve, reject) => {
      const data = Buffer.from(JSON.stringify(body));
      const req = http.request({
        host: to.ip, port: to.port, path, method: 'POST', agent: false, signal: AbortSignal.any([signal, AbortSignal.timeout(timing.stepMs)]),
        headers: { 'content-type': 'application/json', 'content-length': data.length },
      }, (res) => {
        readBody(res).then((raw) => {
          if (!raw) res.destroy();
          const v = raw && parse(raw);
          if (res.statusCode === 200 && v) resolve(v);
          else reject(new PairError(refusalText(v?.error, to.mac, v?.seconds)));
        }, () => reject(new Unreachable()));
      });
      req.on('error', () => reject(new Unreachable()));
      req.end(data);
    });
  }

  async function ask(a: Outgoing): Promise<void> {
    const keys = newKeyPair();
    const { signal } = a.abort;
    const hello = await post(a, '/pair/hello', { v: VERSION, name: myName, key: keys.publicKey.toString('base64url') }, signal);
    const theirKey = bytes(hello.key, KEY_BYTES);
    const promised = bytes(hello.commit, KEY_BYTES);
    const theirName = hello.name;
    if (typeof hello.attempt !== 'string' || hello.attempt.length > 64 || !isName(theirName) || !theirKey || !promised) throw new PairError(refusalText('bad', a.mac, 0));
    a.id = hello.attempt;
    const nonce = randomBytes(NONCE_BYTES);
    const reveal = await post(a, '/pair/nonce', { attempt: a.id, nonce: nonce.toString('base64url') }, signal);
    const theirNonce = bytes(reveal.nonce, NONCE_BYTES);
    if (!theirNonce || !same(commitment({ publicKey: theirKey, nonce: theirNonce }, keys.publicKey), promised)) throw new PairError(TAMPERED);
    a.session = session({ name: myName, publicKey: keys.publicKey, nonce }, { name: theirName, publicKey: theirKey, nonce: theirNonce }, sharedOr(keys, theirKey), 'a');
    a.mac = cleanText(theirName, MAX_NAME) || 'Mac';
    a.step = 'compare';
    a.deadline = setTimeout(() => {
      stopHere(a, 'timeout');
      failAfterEnd(a, a.yes ? endText('timeout', a.mac) : 'Nobody answered here in time, so nothing was added. Try again.');
    }, timing.peopleMs).unref();
    changed();
    await talk(a, a.id, a.session);
  }

  /** Asks for news until it's over. Every message counts up, so a recorded one is worth nothing. */
  async function talk(a: Outgoing, id: string, s: Session): Promise<void> {
    let last = Date.now();
    for (;;) {
      const mine = opts.address();
      if (a.yes && !mine) {
        stopHere(a, 'failed');
        return failAfterEnd(a, NO_TUNNEL_HERE);
      }
      const n = ++a.sent;
      const said = a.yes;
      let reply: Raw | undefined;
      try {
        reply = await post(a, '/pair/say', { attempt: id, box: s.seal({ n, ...(said ? { say: 'yes', ...mine } : { say: 'wait' }) }) }, a.abort.signal);
      } catch (err) {
        if (a.abort.signal.aborted) return;
        if (!(err instanceof Unreachable)) throw err;
        if (Date.now() - last > timing.silenceMs) throw new PairError(`${a.mac} stopped answering, so nothing was added. Check that both Macs are on the same network, then try again.`);
      }
      if (a.abort.signal.aborted) return;
      if (reply) {
        last = Date.now();
        const m = s.open(reply.box);
        if (m?.n !== n) throw new PairError(TAMPERED);
        if (m.say === 'no') throw new PairError(endText(WHYS.has(m.why) ? m.why as Why : 'cancelled', a.mac));
        if (m.say === 'yes') return settle(a, id, s, said ? parseAddress(m) : undefined);
      }
      await new Promise<void>((next) => {
        const t = setTimeout(next, timing.pollMs);
        a.poke = () => { clearTimeout(t); next(); };
        if (a.yes !== said) a.poke(); // confirmed while the request was out
      });
      if (a.abort.signal.aborted) return;
    }
  }

  /** The other Mac has saved the link. Save it here, and say how that went. */
  function settle(a: Outgoing, id: string, s: Session, address: Address | undefined): void {
    let problem = address ? undefined : TAMPERED; // it can't have a yes of ours before we gave one
    if (address) problem = save(a, s, address);
    const last = { n: ++a.sent, ...(problem === undefined ? { say: 'done' } : { say: 'no', why: 'failed' }) };
    post(a, '/pair/say', { attempt: id, box: s.seal(last) }, AbortSignal.timeout(timing.stepMs)).catch(() => {}); // it also gives up by itself
    finish(problem === undefined ? 'done' : 'failed', a, problem);
  }

  /** Undefined, or what went wrong. */
  function save(a: Attempt, s: Session, address: Address): string | undefined {
    try {
      opts.onPaired({ ...s.link, name: a.mac, address, role: a.role });
      a.saved = true;
      return undefined;
    } catch (err) {
      return err instanceof Error && err.message ? cleanText(err.message, 300) : 'Couldn’t save it. Try again.';
    }
  }

  /** After stopHere() took the attempt off: the failure still goes on the screen. */
  function failAfterEnd(a: Attempt, error: string): void {
    if (attempt || !closesAt) return;
    attempt = a as Outgoing | Incoming;
    finish('failed', a, error);
  }

  // ---------- the Mac that is asked ----------

  async function answer(r: Room, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const reply = (status: number, body: object): void => {
      const data = JSON.stringify(body);
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), 'cache-control': 'no-store', connection: 'close' });
      res.end(data);
    };
    const refuse = (error: Refusal, status = 409, seconds?: number): void => reply(status, { error, ...(seconds !== undefined ? { seconds } : {}) });
    try {
      const handler = req.method === 'POST' ? HANDLERS.get(req.url ?? '') : undefined;
      // A web page can't send this content type to another origin without asking first, and nobody answers that question.
      if (!handler || req.headers.origin !== undefined || req.headers['content-type'] !== 'application/json') {
        req.resume();
        return refuse('bad', handler ? 403 : 404);
      }
      const raw = await readBody(req);
      if (raw === undefined) return refuse('bad', 413);
      const body = parse(raw);
      if (!body) return refuse('bad', 400);
      handler(r, plainIp(req.socket.remoteAddress), body, (b) => reply(200, b), refuse);
    } catch { // the connection broke, or a body came too slowly
      res.destroy();
    }
  }
  type Reply = (body: object) => void;
  type Refuse = (error: Refusal, status?: number, seconds?: number) => void;
  const HANDLERS = new Map([['/pair/hello', onHello], ['/pair/nonce', onNonce], ['/pair/say', onSay]]);

  function onHello(r: Room, ip: string, body: Raw, reply: Reply, refuse: Refuse): void {
    if (body.v !== VERSION) return refuse('version');
    const theirKey = bytes(body.key, KEY_BYTES);
    if (!theirKey || !isName(body.name)) return refuse('bad', 400);
    if (attempt?.role === 'adding' && attempt.ip === ip) return refuse('crossed');
    if (attempt) return refuse('busy');
    if (r !== room || r.closing || result) return refuse('closed');
    const wait = waitFor(ip);
    if (wait > 0) return refuse('wait', 429, Math.ceil(wait / 1000));
    if (!opts.address()) return refuse('no-tunnel');
    const keys = newKeyPair();
    const a: Incoming = {
      role: 'added', step: 'hello', ip, mac: cleanText(body.name, MAX_NAME) || 'Mac', id: randomBytes(16).toString('hex'), keys, nonce: randomBytes(NONCE_BYTES),
      theirName: body.name, theirKey, received: 0, yes: false, saved: false, abort: new AbortController(),
    };
    attempt = a;
    a.deadline = setTimeout(() => withdraw(a), timing.stepMs).unref();
    reply({ attempt: a.id, name: myName, key: keys.publicKey.toString('base64url'), commit: commitment({ publicKey: keys.publicKey, nonce: a.nonce }, theirKey).toString('base64url') });
  }

  function onNonce(_r: Room, ip: string, body: Raw, reply: Reply, refuse: Refuse): void {
    const a = attempt;
    const theirNonce = bytes(body.nonce, NONCE_BYTES);
    if (a?.role !== 'added' || a.id !== body.attempt || a.ip !== ip) return refuse('gone');
    // Once only: a second nonce, sent by someone who has seen ours, could choose the digits.
    if (a.step !== 'hello' || !theirNonce) return refuse('bad');
    try {
      a.session = session({ name: a.theirName, publicKey: a.theirKey, nonce: theirNonce }, { name: myName, publicKey: a.keys.publicKey, nonce: a.nonce }, a.keys.shared(a.theirKey), 'b');
    } catch {
      withdraw(a);
      return refuse('bad');
    }
    a.step = 'compare';
    clearTimeout(a.deadline);
    a.deadline = setTimeout(() => {
      stopHere(a, 'timeout');
      failAfterEnd(a, a.yes ? endText('timeout', a.mac) : 'Nobody answered here in time, so nothing was added. Try again.');
    }, timing.peopleMs).unref();
    heardFrom(a);
    reply({ nonce: a.nonce.toString('base64url') });
    changed();
  }

  function onSay(r: Room, ip: string, body: Raw, reply: Reply, refuse: Refuse): void {
    const id = typeof body.attempt === 'string' ? body.attempt : '';
    const a = attempt?.role === 'added' && attempt.id === id ? attempt : undefined;
    const talking = a?.session ? { ip: a.ip, session: a.session, received: a.received } : r.ended.get(id);
    if (!talking || talking.ip !== ip) return refuse('gone');
    // What the other Mac didn't seal, or did earlier, changes nothing.
    const m = talking.session.open(body.box);
    if (!m || typeof m.n !== 'number' || !Number.isSafeInteger(m.n) || m.n <= talking.received) return refuse('bad');
    const { n } = m;
    const say = (v: object): void => reply({ box: talking.session.seal({ n, ...v }) });
    if (!a?.session) {
      const e = r.ended.get(id)!;
      r.ended.delete(id);
      return say({ say: 'no', why: e.why });
    }
    a.received = n;
    heardFrom(a);
    if (m.say === 'no') {
      say({ say: 'no', why: 'cancelled' });
      coolDown(ip);
      return finish('failed', a, endText(WHYS.has(m.why) ? m.why as Why : 'cancelled', a.mac));
    }
    if (a.saved) {
      if (m.say === 'done') {
        say({ say: 'done' });
        cooldowns.delete(ip);
        return finish('done', a);
      }
      return say({ say: 'yes', ...opts.address() }); // it didn't get this the first time
    }
    if (m.say === 'yes') a.theirs = parseAddress(m) ?? a.theirs;
    if (!a.yes || !a.theirs) return say({ say: 'wait' });
    const mine = opts.address();
    const problem = mine ? save(a, a.session, a.theirs) : NO_TUNNEL_HERE;
    if (problem === undefined) return say({ say: 'yes', ...mine });
    say({ say: 'no', why: 'failed' });
    finish('failed', a, problem);
  }

  /** The other Mac is there. Without a word for a while, the attempt is over. */
  function heardFrom(a: Incoming): void {
    clearTimeout(a.silence);
    a.silence = setTimeout(() => {
      coolDown(a.ip);
      finish('failed', a, a.saved
        ? `The connection to ${a.mac} broke at the last step. If ${a.mac} doesn’t show this Mac, add it again.`
        : `${a.mac} stopped answering, so nothing was added. Try again.`);
    }, timing.silenceMs).unref();
  }

  /**
   * An incoming attempt that nobody was shown. Once there is a code, an attempt that the other side ends closes the
   * screen instead: whoever asked knows our code by then, and somebody in the middle could otherwise ask again and
   * again, unseen, until it equals the one on the other Mac. So every code costs a tap here (F108).
   */
  function withdraw(a: Incoming): void {
    if (attempt !== a) return;
    coolDown(a.ip);
    end(a);
    changed();
  }

  function coolDown(ip: string): void {
    const count = (fresh(ip)?.count ?? 0) + 1;
    cooldowns.delete(ip);
    if (cooldowns.size >= MAX_COOLDOWNS) cooldowns.delete(cooldowns.keys().next().value!);
    cooldowns.set(ip, { count, at: Date.now() });
  }
  const fresh = (ip: string) => {
    const c = cooldowns.get(ip);
    return c && Date.now() - c.at < FORGET_COOLDOWN_MS ? c : undefined;
  };
  /** Ms until `ip` may ask again; 0 or less: now. */
  function waitFor(ip: string): number {
    const c = fresh(ip);
    return Math.max(quietUntil, c ? c.at + COOLDOWN_MS[Math.min(c.count, COOLDOWN_MS.length) - 1]! : 0) - Date.now();
  }

  return {
    open,
    close,
    add(id) {
      const target: FoundMac | undefined = room?.finder?.list().find((m) => m.id === id);
      if (attempt && attempt.step !== 'hello') throw new Error('Another Mac is being added. Finish or cancel that first.');
      if (!target || !closesAt || result) throw new Error('That Mac isn’t there any more. Is “Add a Mac” still open on it?');
      if (!opts.address()) throw new Error(NO_TUNNEL_HERE);
      if (attempt) withdraw(attempt as Incoming); // nobody has seen it yet, and the person here comes first
      const a: Outgoing = { role: 'adding', step: 'connecting', ip: target.ip, port: target.port, mac: target.name, sent: 0, yes: false, saved: false, abort: new AbortController() };
      attempt = a;
      changed();
      ask(a).catch((err: unknown) => finish('failed', a, err instanceof PairError ? err.message
        : err instanceof Unreachable ? `Couldn’t reach ${a.mac}. Check that both Macs are on the same network, then try again.` : 'Something went wrong. Try again.'));
    },
    confirm(code) {
      const a = attempt;
      // The question may have changed while the tap was on its way: the yes is for the code they saw (F112).
      if (!a?.session || a.session.code !== code) throw new Error('That request is over. Start again.');
      if (a.step !== 'compare') return; // a double tap
      if (!opts.address()) throw new Error(NO_TUNNEL_HERE);
      a.yes = true;
      a.step = 'waiting';
      if (a.role === 'adding') a.poke?.();
      changed();
    },
    cancel() {
      const a = attempt;
      if (!a || a.step === 'hello' || a.saved) return;
      if (a.role === 'added') quietUntil = Date.now() + timing.quietMs;
      stopHere(a, a.role === 'added' ? 'refused' : 'cancelled');
      changed();
    },
    state,
    onChange(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

// ---------- messages ----------

/** Undefined when it's longer than any message of ours. Rejects if the connection breaks. */
function readBody(stream: IncomingMessage): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    stream.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) resolve(undefined); // the rest is read and dropped until the connection closes
      else chunks.push(c);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
    stream.on('close', () => reject(new Error('closed')));
  });
}

function parse(raw: Buffer): Raw | undefined {
  try {
    const v: unknown = JSON.parse(raw.toString('utf8'));
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Raw : undefined;
  } catch {
    return undefined;
  }
}

function bytes(v: unknown, length: number): Buffer | undefined {
  if (typeof v !== 'string' || v.length > length * 2) return undefined;
  const b = Buffer.from(v, 'base64url');
  return b.length === length ? b : undefined;
}

const isName = (v: unknown): v is string => typeof v === 'string' && v.length <= MAX_NAME * 4;

function parseAddress(m: Raw): Address | undefined {
  const url = typeof m.url === 'string' && m.url.length <= 256 ? normalizePeerUrl(m.url) : undefined;
  return url && typeof m.at === 'number' && Number.isSafeInteger(m.at) && m.at > 0 ? { url, at: m.at } : undefined;
}

function sharedOr(keys: KeyPair, theirs: Buffer): Buffer {
  try {
    return keys.shared(theirs);
  } catch {
    throw new PairError(TAMPERED);
  }
}
