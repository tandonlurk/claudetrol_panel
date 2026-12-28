// The receiving half of LocalSend v2: an HTTPS server on the LAN. Anyone who can reach the port can ask to send;
// nothing is written until `decide` accepts the request, and then only the accepted files, from the same address
// and certificate that asked, up to the announced sizes.
import { constants as cryptoConstants, createHash, randomUUID, type Hash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import type { TLSSocket } from 'node:tls';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { MAX_TRANSFER_FILES } from '@claudetrol/shared';
import type { Landing } from '../inbox';
import type { Identity } from './identity';
import { API, parseFiles, parseInfo, plainIp, type DeviceInfo, type FileDto } from './protocol';

const SMALL_BODY = 64 * 1024;
/** 4000 files (MAX_TRANSFER_FILES) at 500 bytes each. A Mac's manifest is capped well below this (browse.ts). */
const PREPARE_BODY = 2 * 1024 * 1024;
/** `{`, `[` and `,` in a body. An honest offer has under ten per file; millions make parsing stall everything. */
const MAX_MARKS = 100_000;
/** Bodies over SMALL_BODY being read at once from unknown devices: this many, and one per address. */
const LARGE_BODIES = 8;
/** A request's body has this long to arrive, uploads of accepted files excepted. */
const BODY_MS = 15_000;
/** No bytes for this long ends a connection, and with it the session. */
const IDLE_MS = 60_000;
/** A session with no upload running for this long is over. */
const SESSION_IDLE_MS = 90_000;
const MAX_CONNECTIONS = 64;
const MAX_PER_ADDRESS = 16;
/** How long `close` waits for uploads to remove their partial files. The server force-exits at 3 s. */
const CLOSE_MS = 1500;

export interface Offer {
  info: DeviceInfo;
  /** SHA-256 of the certificate the sender proved to hold. */
  fingerprint: string;
  ip: string;
  files: Map<string, FileDto>;
  bytes: number;
  /** Aborted when the sender gives up before there's an answer. */
  signal: AbortSignal;
}

export interface Accepted {
  landing: Landing;
  onProgress(delta: number): void;
  /** Exactly once: every file arrived (`error` undefined), or the session ended without them. */
  onEnd(error?: string): void;
}

export interface ReceiverOptions {
  identity: Identity;
  info: () => DeviceInfo;
  /** Accept (where to put it) or an HTTP status with a reason. Accepted.onEnd is called however it ends. */
  decide(offer: Offer): Promise<Accepted | { status: number; message: string }>;
  /** A device introduced itself; the fingerprint is proven. */
  onRegister(info: DeviceInfo, ip: string): void;
  /** A receiver we're sending to cancelled that session. */
  onCancel(sessionId: string, ip: string): void;
  /** Trusted, or expected: never made to wait for a stranger's large body (F69). */
  known?(fingerprint: string): boolean;
  idleMs?: number;
  /** Tests. */
  bodyMs?: number;
}

export interface Receiver {
  /** Binds `port`, or the next free one (up to +20). */
  listen(port: number, host?: string): Promise<number>;
  port(): number;
  /** Ends a running session. */
  endSession(landing: Landing, reason: string): void;
  close(): Promise<void>;
}

interface Session {
  id: string;
  ip: string;
  fingerprint: string;
  files: Map<string, { dto: FileDto; token: string; state: 'pending' | 'active' | 'done' }>;
  accepted: Accepted;
  aborts: Set<AbortController>;
  idle?: NodeJS.Timeout;
}

function reply(res: ServerResponse, status: number, body?: unknown): void {
  if (res.headersSent || res.destroyed) return;
  if (body === undefined) {
    res.writeHead(status, { 'Content-Length': 0 }).end();
    return;
  }
  const json = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(json) }).end(json);
}
const refuse = (res: ServerResponse, status: number, message: string): void => {
  if (res.headersSent) return; // setHeader would throw
  res.setHeader('Connection', 'close'); // an unread request body may still be coming
  reply(res, status, { message });
};

async function readJson(req: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    size += c.length;
    if (size > limit) throw new TooLarge();
    chunks.push(c);
  }
  const body = Buffer.concat(chunks);
  let marks = 0;
  for (let i = 0; i < body.length; i++) if (body[i] === 0x7b || body[i] === 0x5b || body[i] === 0x2c) marks++;
  if (marks > MAX_MARKS) throw new TooLarge();
  return JSON.parse(body.toString('utf8'));
}
class TooLarge extends Error {}
const TOO_LARGE = 'Too many files at once, send fewer';

/** The certificate fingerprint of the client. TLS has checked that it holds the key; '' without a certificate. */
function clientFingerprint(socket: TLSSocket): string {
  // None on a socket that has closed.
  const raw = socket.getPeerCertificate?.()?.raw;
  return raw ? createHash('sha256').update(raw).digest('hex').toUpperCase() : '';
}

/** Apart, so the parsed body can be collected while someone is being asked. */
function parseOffer(v: unknown): { info: DeviceInfo | undefined; files: Map<string, FileDto> | undefined } {
  const body = v as { info?: unknown; files?: unknown } | null;
  return { info: parseInfo(body?.info), files: parseFiles(body?.files, MAX_TRANSFER_FILES) };
}

export function createReceiver(opts: ReceiverOptions): Receiver {
  const idleMs = opts.idleMs ?? IDLE_MS;
  const sessions = new Map<string, Session>();
  const uploads = new Set<Promise<void>>();
  /** Addresses whose large body is being read. */
  const reading = new Set<string>();
  const connections = new Map<string, number>();

  const server = https.createServer({
    cert: opts.identity.cert,
    key: opts.identity.key,
    requestCert: true,
    rejectUnauthorized: false, // every device signs its own; the fingerprint is what counts
    minVersion: 'TLSv1.2',
    // A resumed session has no client certificate to look at.
    secureOptions: cryptoConstants.SSL_OP_NO_TICKET,
    sessionTimeout: 1,
    requestTimeout: 0, // the default ends every request after 5 minutes, big files included
    headersTimeout: opts.bodyMs ?? BODY_MS,
    // How often the line above is looked at; the default, 30 s, lets half a request hold a connection for 45.
    connectionsCheckingInterval: Math.min(opts.bodyMs ?? 5000, 5000),
    handshakeTimeout: 10_000,
    keepAliveTimeout: idleMs,
  }, (req, res) => {
    // Nothing a stranger sends may end the process, which also serves the panel: no rejection goes unhandled.
    handle(req, res)
      .catch((e) => (e instanceof TooLarge ? refuse(res, 413, TOO_LARGE) : refuse(res, 400, 'Bad request')))
      .catch(() => res.destroy());
  });
  server.maxConnections = MAX_CONNECTIONS;
  server.setTimeout(idleMs, (s) => s.destroy());
  server.on('tlsClientError', () => {});
  server.on('error', () => {}); // a failed accept, say; `listen` reports its own
  server.on('connection', (socket) => {
    const ip = plainIp(socket.remoteAddress);
    const n = connections.get(ip) ?? 0;
    if (n >= MAX_PER_ADDRESS) return void socket.destroy();
    connections.set(ip, n + 1);
    socket.once('close', () => {
      const left = connections.get(ip)! - 1;
      if (left) connections.set(ip, left);
      else connections.delete(ip);
    });
  });

  function touch(s: Session): void {
    clearTimeout(s.idle);
    if (!s.aborts.size) s.idle = setTimeout(() => end(s, 'the sender went away'), Math.max(idleMs, opts.idleMs ?? SESSION_IDLE_MS)).unref();
  }

  function end(s: Session, error?: string): void {
    if (!sessions.delete(s.id)) return;
    clearTimeout(s.idle);
    for (const a of s.aborts) a.abort();
    finished(s.accepted, error);
  }

  /** Runs from timers and event listeners, where a throw would end the process. */
  function finished(accepted: Accepted, error?: string): void {
    try {
      accepted.onEnd(error);
    } catch (e) {
      console.error('[claudetrol] files:', e);
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'https://localhost');
    const socket = req.socket as TLSSocket; // `req.socket` is null once a half-read request is destroyed (F67)
    const ip = plainIp(socket.remoteAddress);
    const route = `${req.method} ${url.pathname}`;
    // requestTimeout is off for big files, so everything else gets its own deadline (F52).
    // It runs on past the answer, for a body that is still trickling in then.
    const late = setTimeout(() => { if (!req.complete) socket.destroy(); }, opts.bodyMs ?? BODY_MS).unref();
    const arrived = (): void => {
      clearTimeout(late);
      socket.off('close', arrived);
    };
    socket.once('close', arrived);
    req.once('end', arrived);
    res.once('close', () => { if (req.complete) arrived(); });
    if (route === `GET ${API}/info`) return reply(res, 200, opts.info());
    if (route === `POST ${API}/register`) {
      const info = parseInfo(await readJson(req, SMALL_BODY));
      if (info && info.fingerprint === clientFingerprint(socket)) opts.onRegister(info, ip);
      return reply(res, 200, opts.info());
    }
    if (route === `POST ${API}/prepare-upload`) return prepare(req, res, socket, ip);
    if (route === `POST ${API}/upload`) {
      const done = upload(req, res, url, socket, ip, late);
      uploads.add(done);
      return done.finally(() => uploads.delete(done));
    }
    if (route === `POST ${API}/cancel`) {
      const id = url.searchParams.get('sessionId') ?? '';
      const s = sessions.get(id);
      if (s) {
        if (s.ip === ip && s.fingerprint === clientFingerprint(socket)) end(s, 'cancelled by the sender');
      } else if (id) opts.onCancel(id, ip);
      return reply(res, 200);
    }
    return refuse(res, 404, 'Not found');
  }

  async function prepare(req: IncomingMessage, res: ServerResponse, socket: TLSSocket, ip: string): Promise<void> {
    const fingerprint = clientFingerprint(socket);
    // Without a certificate there's no telling who asks, now or when the files come. Nothing is read for them.
    if (!fingerprint) return refuse(res, 403, 'A client certificate is required');
    const declared = Number(req.headers['content-length'] ?? NaN);
    if (declared > PREPARE_BODY) return refuse(res, 413, TOO_LARGE);
    const large = !(declared <= SMALL_BODY) && !opts.known?.(fingerprint); // or not announced
    if (large) {
      if (reading.size >= LARGE_BODIES || reading.has(ip)) return refuse(res, 429, 'Busy, try again in a moment');
      reading.add(ip);
    }
    let offer: ReturnType<typeof parseOffer>;
    try {
      offer = parseOffer(await readJson(req, PREPARE_BODY));
    } finally {
      if (large) reading.delete(ip);
    }
    const { info, files } = offer;
    if (!info || !files) return refuse(res, 400, 'Invalid request');
    if (info.fingerprint !== fingerprint) return refuse(res, 403, 'A client certificate is required');
    const gone = new AbortController();
    res.once('close', () => { if (!res.writableFinished) gone.abort(); });
    const bytes = [...files.values()].reduce((n, f) => n + f.size, 0);
    socket.setTimeout(0); // someone may have to be asked; `decide` has its own time limit
    const d = await opts.decide({ info, fingerprint, ip, files, bytes, signal: gone.signal });
    socket.setTimeout(idleMs);
    if ('status' in d) return refuse(res, d.status, d.message);
    if (gone.signal.aborted) return finished(d, 'the sender went away');
    const s: Session = {
      id: randomUUID(), ip, fingerprint, accepted: d, aborts: new Set(),
      files: new Map([...files].map(([id, dto]) => [id, { dto, token: randomUUID(), state: 'pending' as const }])),
    };
    sessions.set(s.id, s);
    touch(s);
    reply(res, 200, { sessionId: s.id, files: Object.fromEntries([...s.files].map(([id, f]) => [id, f.token])) });
  }

  async function upload(req: IncomingMessage, res: ServerResponse, url: URL, socket: TLSSocket, ip: string, late: NodeJS.Timeout): Promise<void> {
    const q = url.searchParams;
    const s = sessions.get(q.get('sessionId') ?? '');
    const f = s?.files.get(q.get('fileId') ?? '');
    if (!s || !f || f.token !== q.get('token') || f.state !== 'pending' || s.ip !== ip || s.fingerprint !== clientFingerprint(socket)) {
      return refuse(res, 403, 'Invalid token or IP address');
    }
    clearTimeout(late);
    f.state = 'active';
    const abort = new AbortController();
    s.aborts.add(abort);
    touch(s);
    const { landing, onProgress } = s.accepted;
    const want = f.dto.size;
    const hash: Hash | undefined = f.dto.sha256 ? createHash('sha256') : undefined;
    let got = 0;
    let part: Awaited<ReturnType<Landing['begin']>> | undefined;
    try {
      part = await landing.begin();
      const meter = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          got += chunk.length;
          if (got > want) return cb(new Error('more data than announced'));
          hash?.update(chunk);
          try { onProgress(chunk.length); } catch (e) { return cb(e as Error); } // a throw here would not be caught
          cb(null, chunk);
        },
      });
      await pipeline(req, meter, part.stream, { signal: abort.signal });
      if (got !== want) throw new Error('the file arrived incomplete');
      if (hash && hash.digest('hex') !== f.dto.sha256) throw new Error('the file arrived damaged');
      const modified = f.dto.metadata?.modified ? Date.parse(f.dto.metadata.modified) : NaN;
      await landing.commit(part, f.dto.fileName, Number.isNaN(modified) ? undefined : modified);
    } catch (err) {
      if (part) await landing.discard(part).catch(() => {});
      s.aborts.delete(abort);
      const full = (err as NodeJS.ErrnoException).code === 'ENOSPC';
      end(s, full ? 'the disk is full' : req.destroyed && got < want ? 'the connection was lost' : (err as Error).message);
      return refuse(res, 500, 'Could not save the file');
    }
    s.aborts.delete(abort);
    f.state = 'done';
    // Ended before the answer goes out: once the sender knows it's done, `saved` is complete.
    if ([...s.files.values()].every((x) => x.state === 'done')) end(s);
    else if (sessions.has(s.id)) touch(s);
    reply(res, 200);
  }

  return {
    async listen(port, host = '0.0.0.0') {
      for (let p = port; ; p++) {
        try {
          await new Promise<void>((resolve, reject) => {
            const failed = (e: Error): void => { reject(e); };
            server.once('error', failed);
            server.listen(p, host, () => { server.off('error', failed); resolve(); });
          });
          return (server.address() as AddressInfo).port;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || p >= port + 20 || p >= 65535) throw err;
        }
      }
    },
    port: () => (server.address() as AddressInfo | null)?.port ?? 0,
    endSession(landing, reason) {
      for (const s of [...sessions.values()]) if (s.accepted.landing === landing) end(s, reason);
    },
    async close() {
      for (const s of [...sessions.values()]) end(s, 'the server is stopping');
      if (server.listening) {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
      }
      // The process may exit next: let the aborted uploads discard what they had (T2-2).
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([Promise.allSettled(uploads), new Promise((r) => { timer = setTimeout(r, CLOSE_MS); })]);
      clearTimeout(timer);
    },
  };
}
