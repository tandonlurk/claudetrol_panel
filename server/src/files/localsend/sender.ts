// The sending half of LocalSend v2. The receiver's certificate is checked before a single byte of a request goes
// out, so neither file names nor contents reach a device other than the one that was picked.
import { createHash } from 'node:crypto';
import http, { type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import tls, { type TLSSocket } from 'node:tls';
import type { ManifestFile } from '@claudetrol/shared';
import { FilesError } from '../errors';
import type { Scope } from '../scope';
import type { Identity } from './identity';
import { API, type DeviceInfo } from './protocol';

const CONNECT_MS = 4000;
const IDLE_MS = 60_000;

export interface Target { addresses: string[]; port: number; fingerprint: string }

function connect(id: Identity, host: string, t: Target, signal?: AbortSignal): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const s = tls.connect({
      host, port: t.port, cert: id.cert, key: id.key, minVersion: 'TLSv1.2',
      rejectUnauthorized: false, // self-signed; pinned by fingerprint below
    });
    const fail = (e: Error): void => { clearTimeout(timer); s.destroy(); reject(e); };
    const timer = setTimeout(() => fail(new Error('timed out')), CONNECT_MS);
    const onAbort = (): void => fail(new Error('cancelled'));
    signal?.addEventListener('abort', onAbort, { once: true });
    s.once('error', fail);
    s.once('secureConnect', () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      const raw = s.getPeerCertificate()?.raw;
      const got = raw ? createHash('sha256').update(raw).digest('hex').toUpperCase() : '';
      if (got !== t.fingerprint) return fail(new Error('it is not the expected device'));
      s.off('error', fail);
      s.on('error', () => {}); // from here on http.request reports it
      resolve(s);
    });
  });
}

/** A connection to the one address that answers with the right certificate. */
async function reach(id: Identity, t: Target, signal?: AbortSignal): Promise<{ host: string; socket: TLSSocket }> {
  const tries = t.addresses.slice(0, 16).map(async (host) => ({ host, socket: await connect(id, host, t, signal) }));
  const first = await Promise.any(tries).catch(() => undefined);
  if (!first) throw new FilesError('offline', 'could not reach it over the local network: both devices must be on the same Wi-Fi, and its firewall must allow it');
  for (const p of tries) p.then((x) => { if (x.socket !== first.socket) x.socket.destroy(); }, () => {});
  return first;
}

/** An http.Agent whose connections are TLS sockets to one verified device. */
class PinnedAgent extends http.Agent {
  constructor(private readonly dial: () => Promise<TLSSocket>, private first?: TLSSocket) {
    super({ keepAlive: true, maxSockets: 2, timeout: IDLE_MS });
  }
  override createConnection(_o: unknown, cb?: (err: Error | null, s: Duplex) => void): undefined {
    const s = this.first && !this.first.destroyed ? Promise.resolve(this.first) : this.dial();
    this.first = undefined;
    s.then((x) => cb?.(null, x), (e: Error) => cb?.(e, undefined as never));
    return undefined;
  }
}

async function text(res: IncomingMessage): Promise<string> {
  let out = '';
  for await (const c of res) {
    out += String(c);
    if (out.length > 4 * 1024 * 1024) throw new Error('reply too large');
  }
  return out;
}

export interface SendOptions {
  identity: Identity;
  info: DeviceInfo;
  target: Target;
  scope: Scope;
  files: ManifestFile[];
  signal: AbortSignal;
  /** How long the receiver may take to accept. */
  acceptMs: number;
  onProgress(delta: number): void;
  /** The receiver accepted; `cancel` calls from its address name this session. */
  onAccepted(sessionId: string, host: string): void;
}

/** Sends the files; resolves once the receiver has confirmed every one of them. */
export async function sendFiles(o: SendOptions): Promise<void> {
  const { host, socket } = await reach(o.identity, o.target, o.signal);
  const agent = new PinnedAgent(() => connect(o.identity, host, o.target), socket);
  let sessionId: string | undefined;

  const request = (path: string, headers: Record<string, string | number>, timeout: number): { req: http.ClientRequest; res: Promise<IncomingMessage> } => {
    const req = http.request({ host, port: o.target.port, agent, method: 'POST', path: `${API}${path}`, headers, signal: o.signal, timeout });
    req.once('timeout', () => req.destroy(new Error('it stopped answering')));
    const res = new Promise<IncomingMessage>((resolve, reject) => { req.once('response', resolve); req.once('error', reject); });
    res.catch(() => {}); // awaited later; an upload that breaks off is reported from there
    return { req, res };
  };

  try {
    const files = Object.fromEntries(o.files.map((f, i) => [`f${i}`, {
      id: `f${i}`, fileName: f.name, size: f.size, fileType: 'application/octet-stream',
      ...(f.mtime ? { metadata: { modified: new Date(f.mtime).toISOString() } } : {}),
    }]));
    const body = JSON.stringify({ info: o.info, files });
    const ask = request('/prepare-upload', { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }, o.acceptMs);
    ask.req.end(body);
    const answer = await ask.res;
    const reply = await text(answer);
    if (answer.statusCode === 204) return; // it wants none of them, and says that's fine
    if (answer.statusCode !== 200) {
      let why = '';
      try { why = String((JSON.parse(reply) as { message?: unknown }).message ?? ''); } catch { /* no reason given */ }
      if (answer.statusCode === 403) throw new FilesError('failed', why && why !== 'Rejected' ? why.slice(0, 300) : 'it declined the files');
      if (answer.statusCode === 401) throw new FilesError('failed', 'it asks for a PIN, which Claudetrol does not support: turn the PIN off in LocalSend');
      if (answer.statusCode === 409) throw new FilesError('failed', 'it is busy with another transfer');
      if (answer.statusCode === 507) throw new FilesError('no_space', why || 'it has no room');
      throw new FilesError('failed', `it answered ${answer.statusCode}${why ? `: ${why.slice(0, 200)}` : ''}`);
    }
    const ok = JSON.parse(reply) as { sessionId?: unknown; files?: Record<string, unknown> };
    if (typeof ok.sessionId !== 'string' || !ok.files) throw new FilesError('failed', 'it sent an answer that makes no sense');
    sessionId = ok.sessionId;
    o.onAccepted(sessionId, host);

    for (const [i, f] of o.files.entries()) {
      const token = ok.files[`f${i}`];
      if (typeof token !== 'string') continue; // the user left this one out on the other device
      const { fh, st } = await o.scope.open(f.path);
      try {
        if (st.size !== f.size) throw new FilesError('failed', `${f.name} changed after it was picked`);
        const q = new URLSearchParams({ sessionId, fileId: `f${i}`, token });
        const up = request(`/upload?${q}`, { 'Content-Type': 'application/octet-stream', 'Content-Length': f.size }, IDLE_MS);
        let answered = false;
        up.req.once('response', () => { answered = true; });
        if (f.size === 0) up.req.end();
        else {
          const meter = new Transform({ transform(c: Buffer, _e, cb) { o.onProgress(c.length); cb(null, c); } });
          // A refusal can come before everything is sent; then its answer says more than the broken pipe.
          await pipeline(fh.createReadStream({ start: 0, end: f.size - 1, autoClose: false, highWaterMark: 512 * 1024 }), meter, up.req)
            .catch((e: Error) => { if (o.signal.aborted || !answered) throw e; });
        }
        const res = await up.res;
        await text(res);
        if (res.statusCode !== 200) throw new FilesError('failed', `it could not save ${f.name}`);
      } finally {
        await fh.close().catch(() => {});
      }
    }
    sessionId = undefined;
  } finally {
    if (sessionId) await cancelSession(o.identity, { ...o.target, addresses: [host] }, sessionId);
    agent.destroy();
  }
}

/** Tells the receiver we've stopped. Best effort. */
async function cancelSession(id: Identity, t: Target, sessionId: string): Promise<void> {
  await post(id, t, `/cancel?${new URLSearchParams({ sessionId })}`, '').catch(() => {});
}

/** One small request on its own connection; the reply's JSON, if any. */
export async function post(id: Identity, t: Target, path: string, body: string): Promise<unknown> {
  const { host, socket } = await reach(id, t);
  try {
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = http.request({
        host, port: t.port, method: 'POST', path: `${API}${path}`, createConnection: () => socket, timeout: CONNECT_MS,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      }, resolve);
      req.once('timeout', () => req.destroy(new Error('timed out')));
      req.once('error', reject);
      req.end(body);
    });
    const t2 = await text(res);
    return t2 ? JSON.parse(t2) as unknown : undefined;
  } finally {
    socket.destroy();
  }
}
