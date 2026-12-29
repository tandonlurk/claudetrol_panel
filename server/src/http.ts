// HTTP server (A2): auth endpoints, static web app and the /ws upgrade (ws.ts) on TCP; Claude hook
// ingest on a separate Unix socket (listenHook).
import { createReadStream } from 'node:fs';
import { chmod, realpath, rm, stat } from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import net, { type AddressInfo } from 'node:net';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { PROTOCOL_VERSION, WS_PATH, type MemeList, type SessionInfo } from '@claudetrol/shared';
import { safeEqual } from './auth';
import { MAX_SOCKET_PATH } from './config';
import { describeDevice, TOUCH_HEADER } from './devices';
import { describeError } from './files/errors';
import { parseAgentRequest } from './files/parse';
import { createHostPolicy } from './hosts';
import { LINK_PATH, MAX_LINK_BODY } from './link/messages';
import { defaultMemesDir, findMeme, scanMemes } from './memes';
import { keyFromHeader, requestIsSecure } from './request';
import { SIGNIN_HEADER, SIGNIN_PAGE, SIGNIN_SCRIPT, SIGNIN_SCRIPT_PATH } from './signin';
import type { LinkService } from './link/types';
import type { DeviceLabel, ServerDeps } from './types';
import { attachWebSocket, originAllowed, type WebSocketOptions } from './ws';

export { isLoopbackAddress } from './auth';
export { MAX_SOCKET_PATH } from './config';
export { requestIsSecure } from './request';

export type ServerOptions = WebSocketOptions;

export interface ClaudetrolServer {
  /** The underlying node:http server. */
  server: http.Server;
  /** Resolves with the bound port (pass 0 for an ephemeral one). */
  listen(port: number, host: string): Promise<number>;
  /**
   * Serve `POST /api/hook` on a Unix socket (mode 0600, meant for the 0700 config dir). Hooks never go over
   * TCP, so they can't reach the port cloudflared forwards, and when Claudetrol isn't running they go
   * nowhere (SECURITY-REVIEW F3). Replaces a stale socket file; rejects if another live server owns it.
   */
  listenHook(socketPath: string): Promise<void>;
  close(): Promise<void>;
}

/** true when something is accepting connections on the Unix socket at `p`. */
function socketIsLive(p: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect(p);
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });
}

const HOOK_BODY_LIMIT = 2 * 1024 * 1024; // UserPromptSubmit bodies include the whole prompt

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
};

export function contentType(file: string): string {
  return CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
}

function firstHeader(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/**
 * CSP for every response (F12). Terminal output is rendered as HTML in the app, so an XSS there would
 * drive the WebSocket; this keeps script to our own files. 'unsafe-inline' styles are needed for the
 * inline <style> blocks and ansi_up's style attributes. The socket's own host is listed explicitly in
 * connect-src because older Safari doesn't treat ws:/wss: as 'self'. `host` must already be allowed.
 */
export function contentSecurityPolicy(host: string | undefined): string {
  let wsSources = '';
  if (host) {
    try {
      const h = new URL(`http://${host}`).host;
      wsSources = ` ws://${h} wss://${h}`;
    } catch { /* no explicit ws source */ }
  }
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    `connect-src 'self'${wsSources}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

function htmlPage(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">`
    + `<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>`
    + `<style>body{font:16px/1.5 system-ui,sans-serif;margin:2rem auto;max-width:32rem;padding:0 1rem;`
    + `color:#ddd;background:#111}code{background:#222;padding:.1em .3em;border-radius:4px}</style></head>`
    + `<body><h1>${escapeHtml(title)}</h1>${body}</body></html>\n`;
}

function send(res: ServerResponse, status: number, body: string, type: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body), ...headers });
  res.end(body);
}
const sendText = (res: ServerResponse, status: number, body: string, headers?: Record<string, string>): void =>
  send(res, status, body.endsWith('\n') ? body : `${body}\n`, 'text/plain; charset=utf-8', headers);
const sendJson = (res: ServerResponse, status: number, value: unknown, headers?: Record<string, string>): void =>
  send(res, status, JSON.stringify(value), 'application/json; charset=utf-8', headers);
const sendHtml = (res: ServerResponse, status: number, html: string): void =>
  send(res, status, html, 'text/html; charset=utf-8');

function methodNotAllowed(res: ServerResponse, allow: string): void {
  sendText(res, 405, 'Method Not Allowed', { Allow: allow });
}

type BodyResult = { ok: true; body: string } | { ok: false; tooLarge: true } | { ok: false; tooLarge: false };

function readBody(req: IncomingMessage, limit: number): Promise<BodyResult> {
  return new Promise((resolve) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      resolve({ ok: false, tooLarge: true });
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        chunks.length = 0;
        resolve({ ok: false, tooLarge: true });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve({ ok: true, body: Buffer.concat(chunks).toString('utf8') });
    });
    req.on('error', () => {
      if (done) return;
      done = true;
      resolve({ ok: false, tooLarge: false });
    });
  });
}

async function fileStat(file: string): Promise<import('node:fs').Stats | undefined> {
  try {
    const s = await stat(file);
    return s.isFile() ? s : undefined;
  } catch {
    return undefined;
  }
}

export function createServer(deps: ServerDeps, opts: ServerOptions = {}): ClaudetrolServer {
  const { store, auth, hookSecret, parseHookRequest, serverVersion } = deps;
  const hosts = deps.hosts ?? createHostPolicy({ bindHost: '127.0.0.1' });
  const staticRoot = path.resolve(deps.staticDir);
  let realRoot: string | undefined;
  const memesDir = deps.memesDir ?? defaultMemesDir();

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      console.error('[claudetrol] request failed:', err);
      if (!res.headersSent) sendText(res, 500, 'Internal Server Error');
      else res.destroy();
    });
  });
  const wsHandle = attachWebSocket(server, { ...deps, hosts }, opts);

  // Hook ingest lives on its own server so it can listen on a Unix socket only.
  const hookServer = http.createServer((req, res) => {
    handleHookSocket(req, res).catch((err: unknown) => {
      console.error('[claudetrol] hook request failed:', err);
      if (!res.headersSent) sendText(res, 500, 'Internal Server Error');
      else res.destroy();
    });
  });
  let hookSocketPath: string | undefined;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');

    // DNS rebinding (F10): a page on someone else's domain that resolves to us still sends its own Host.
    if (!hosts.allows(req.headers.host)) {
      req.resume();
      return sendText(res, 421, 'Misdirected Request', { 'Cache-Control': 'no-store' });
    }
    res.setHeader('Content-Security-Policy', contentSecurityPolicy(req.headers.host));

    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      return sendText(res, 400, 'Bad Request');
    }
    const p = url.pathname;
    const method = req.method ?? 'GET';

    if (p === '/auth' || p.startsWith('/auth/') || p === '/api' || p.startsWith('/api/')) {
      res.setHeader('Cache-Control', 'no-store');
    }

    if (p === '/healthz') {
      if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
      return sendText(res, 200, 'ok', { 'Cache-Control': 'no-store' });
    }
    if (p === '/auth') {
      if (method === 'POST') return handleCodeSignIn(req, res);
      if (method !== 'GET') return methodNotAllowed(res, 'GET, POST'); // HEAD redeems nothing (F21)
      return handleAuth(req, res, url);
    }
    if (p === SIGNIN_SCRIPT_PATH) {
      if (method !== 'GET') return methodNotAllowed(res, 'GET');
      return send(res, 200, SIGNIN_SCRIPT, 'text/javascript; charset=utf-8');
    }
    if (p === LINK_PATH && deps.links) {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      return handleLink(req, res, deps.links);
    }
    if (p === '/api/session') {
      if (method !== 'GET') return methodNotAllowed(res, 'GET');
      if (!requireSession(req, res, auth.isAuthed(req.headers.cookie, req.headers.host, keyFromHeader(req)))) return;
      const info: SessionInfo = { ok: true, serverVersion, protocol: PROTOCOL_VERSION };
      return sendJson(res, 200, info);
    }
    if (p === '/api/logout') {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      return handleLogout(req, res);
    }
    if (p === '/api/memes' || p.startsWith('/api/memes/')) {
      if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
      // Cookie only: the app shows these in <img> and <audio>, which can't send the key (F18).
      if (!requireSession(req, res, auth.isCookieAuthed(req.headers.cookie, req.headers.host))) return;
      return serveMemes(req, res, p);
    }
    if (p === '/api' || p.startsWith('/api/') || p.startsWith('/auth/')) {
      return sendJson(res, 404, { ok: false, error: 'not found' });
    }
    if (p === WS_PATH) {
      return sendText(res, 426, 'Upgrade Required', { Upgrade: 'websocket', Connection: 'Upgrade' });
    }
    if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
    return serveStatic(req, res, p);
  }

  /**
   * The signed-in check shared by every /api route that needs one, so none of them is an unlimited way to
   * guess cookies. False once it has answered 401 or 429.
   */
  function requireSession(req: IncomingMessage, res: ServerResponse, authed: boolean): boolean {
    if (authed) return true;
    // A wrong cookie is a failed attempt; no cookie at all is just "not signed in" (F5). The wrong one is
    // cleared, so the browser stops sending it and later checks don't count (F16). A live session's cookie is
    // neither, whether it lacks the key or belongs to another port's sign-in: clearing it would let any local
    // port sign the user out (F18, F21). A wrong key isn't counted either: 128 bits can't be guessed, so the
    // limit would protect nothing and only lock out a browser whose stored key went stale.
    if (auth.hasCookie(req.headers.cookie) && !auth.holdsLiveSession(req.headers.cookie)) {
      const clear = { 'Set-Cookie': auth.clearCookie(requestIsSecure(req)) };
      const ip = auth.clientIp(req.headers, req.socket.remoteAddress);
      if (auth.isRateLimited(ip)) tooManyAttempts(res, clear);
      else {
        auth.recordFailure(ip);
        sendJson(res, 401, { ok: false, error: 'unauthorized' }, clear);
      }
    } else sendJson(res, 401, { ok: false, error: 'unauthorized' });
    return false;
  }

  /** P12: the meme list, or one file from the meme folder. The caller has checked the session. */
  async function serveMemes(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    if (pathname === '/api/memes') {
      const list: MemeList = { ok: true, files: (await scanMemes(memesDir)).files };
      return sendJson(res, 200, list);
    }
    let name: string;
    try {
      name = decodeURIComponent(pathname.slice('/api/memes/'.length));
    } catch {
      return sendText(res, 400, 'Bad Request');
    }
    const meme = await findMeme(memesDir, name);
    if (!meme) return sendJson(res, 404, { ok: false, error: 'not found' });
    sendFile(req, res, meme.file, meme.st, 'private, no-cache');
  }

  function tooManyAttempts(res: ServerResponse, headers: Record<string, string> = {}): void {
    sendText(res, 429, 'Too many attempts. Try again in a minute.', { 'Retry-After': '60', ...headers });
  }

  /** `GET /auth`: a token signs in at once (scripts, hubs); a code only gets the page with the button (F21). */
  function handleAuth(req: IncomingMessage, res: ServerResponse, url: URL): void {
    // A valid token always wins, even from a rate-limited IP; only failures are limited (F5). That is safe
    // because tokens and codes are 128 bits or more: if either ever becomes a short typed code, limit /auth
    // before checking it. Each login gets its own session, bound to the Host it came in on (F6).
    const token = url.searchParams.get('token');
    if (token !== null && auth.checkToken(token)) {
      const { cookie, location } = signIn(req, { name: 'Access token', type: 'script' });
      res.writeHead(303, { Location: location, 'Set-Cookie': cookie, 'Content-Length': 0 });
      res.end();
      return;
    }
    if (token === null && url.searchParams.get('code')) return sendHtml(res, 200, SIGNIN_PAGE);
    // A bare /auth guesses nothing, so only a wrong token counts (F21).
    if (token) {
      const ip = auth.clientIp(req.headers, req.socket.remoteAddress);
      if (auth.isRateLimited(ip)) return tooManyAttempts(res);
      auth.recordFailure(ip);
    }
    // Public page: no pid or other local detail (F19).
    sendHtml(res, 401, htmlPage('Not signed in',
      '<p>This sign-in link is invalid, already used, or expired. Each link works once, for 10 minutes.</p>'
      + '<p>For a fresh QR code, look at the setup page in your Mac\'s browser, or open Devices on a device that '
      + 'is still signed in. If you have neither, run the <code>kill -USR1</code> command shown in the Claudetrol '
      + 'terminal on your Mac.</p>'));
  }

  /** A new session, and where the app goes with it. The fragment never reaches any server (F18). */
  function signIn(req: IncomingMessage, device: DeviceLabel): { cookie: string; location: string } {
    const { cookie, key } = auth.login(requestIsSecure(req), req.headers.host, { device, replaces: req.headers.cookie });
    return { cookie, location: key === undefined ? '/' : `/#k=${key}` };
  }

  /** The body of a request to /auth, or undefined once it has answered 400 or 413. */
  async function smallBody(req: IncomingMessage, res: ServerResponse, limit: number): Promise<string | undefined> {
    const body = await readBody(req, limit);
    if (body.ok) return body.body;
    req.resume();
    // Drain for a moment, so a client still sending can read the answer, then cut it off (F104).
    if (body.tooLarge) setTimeout(() => { if (!req.complete) req.socket.destroy(); }, 1000).unref();
    sendJson(res, body.tooLarge ? 413 : 400, { ok: false, error: 'bad request body' });
    return undefined;
  }

  /** `POST /auth`, from the button: redeems the login code in the body. */
  async function handleCodeSignIn(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.headers[SIGNIN_HEADER] === undefined) {
      req.resume();
      return sendJson(res, 403, { ok: false, error: 'not the sign-in page' });
    }
    const body = await smallBody(req, res, 256);
    if (body === undefined) return;
    if (body && auth.redeemCode(body)) {
      const { cookie, location } = signIn(req, describeDevice(req.headers['user-agent'], firstHeader(req.headers[TOUCH_HEADER])));
      return sendJson(res, 200, { ok: true, location }, { 'Set-Cookie': cookie });
    }
    if (body) {
      const ip = auth.clientIp(req.headers, req.socket.remoteAddress);
      if (auth.isRateLimited(ip)) return tooManyAttempts(res);
      auth.recordFailure(ip);
    }
    sendJson(res, 401, { ok: false, error: 'invalid, used or expired code' });
  }

  /** `POST /auth/link` (P20): a linked Mac signs in, moved, or says goodbye. The body proves who it is. */
  async function handleLink(req: IncomingMessage, res: ServerResponse, links: LinkService): Promise<void> {
    if (req.headers.origin !== undefined) { // a web page: servers don't send one
      req.resume();
      return sendJson(res, 403, { ok: false, error: 'not for browsers' });
    }
    const body = await smallBody(req, res, MAX_LINK_BODY);
    if (body === undefined) return;
    const answer = links.handle(body, req.headers.host);
    if (answer.kind === 'signIn') {
      const { cookie, key } = auth.login(requestIsSecure(req), req.headers.host, {
        link: answer.hub.id, device: { name: answer.hub.name, type: 'computer' },
      });
      return sendJson(res, 200, answer.proof(cookie, key), { 'Set-Cookie': cookie });
    }
    if (answer.failed) { // the keys are 256 bits, so like a token a good message always gets through (F5)
      const ip = auth.clientIp(req.headers, req.socket.remoteAddress);
      if (auth.isRateLimited(ip)) return tooManyAttempts(res);
      auth.recordFailure(ip);
    }
    sendJson(res, answer.status, answer.body);
  }

  /**
   * POST /api/logout (P3): same-origin only, ends the caller's session, clears the cookie, and the socket
   * layer closes that session's sockets with 4401. 204 for a same-origin call, signed in or not, except 409
   * when the cookie is a live session's that this request can't prove it owns: that one is left alone (F18),
   * and the app mustn't report it as signed out (F101).
   */
  function handleLogout(req: IncomingMessage, res: ServerResponse): void {
    req.resume();
    if (!originAllowed(req.headers.origin, req.headers.host, requestIsSecure(req))) {
      return sendJson(res, 403, { ok: false, error: 'cross-origin logout refused' });
    }
    const ended = auth.logout(req.headers.cookie, req.headers.host, keyFromHeader(req));
    if (ended === undefined && auth.holdsLiveSession(req.headers.cookie)) {
      return sendJson(res, 409, { ok: false, error: 'the session is still live: sign-in key missing or wrong' });
    }
    res.writeHead(204, { 'Set-Cookie': auth.clearCookie(requestIsSecure(req)) });
    res.end();
  }

  async function handleHookSocket(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    let p: string;
    try {
      p = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      req.resume();
      return sendText(res, 400, 'Bad Request');
    }
    if (p !== '/api/hook' && p !== '/api/files') {
      req.resume();
      return sendJson(res, 404, { ok: false, error: 'not found' });
    }
    if (req.method !== 'POST') {
      req.resume();
      return methodNotAllowed(res, 'POST');
    }
    // Only this user can reach the socket (0600 in a 0700 dir); the secret and parseHookRequest's
    // proxy-header check stay as defense in depth. Check the secret before reading up to 2 MiB of body (F13).
    const given = firstHeader(req.headers['x-claudetrol-secret']);
    if (!hookSecret || given === undefined || !safeEqual(given, hookSecret)) {
      req.resume();
      return sendJson(res, 403, { ok: false, error: 'bad hook secret' });
    }
    if (p === '/api/files') return handleAgentFiles(req, res);
    const body = await readBody(req, HOOK_BODY_LIMIT);
    if (!body.ok) {
      if (body.tooLarge) return sendJson(res, 413, { ok: false, error: 'payload too large' });
      return sendJson(res, 400, { ok: false, error: 'bad request body' });
    }
    const result = parseHookRequest({ headers: req.headers, body: body.body }, hookSecret);
    if (!result.ok) return sendJson(res, result.status, { ok: false, error: result.error });
    store.applyHook(result.event);
    res.writeHead(204);
    res.end();
  }

  /** P16: file requests from agents on this Mac. The caller has checked the secret. */
  async function handleAgentFiles(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req, 64 * 1024);
    if (!body.ok) return sendJson(res, 400, { ok: false, code: 'bad_request', error: 'bad request body' });
    if (!deps.files) return sendJson(res, 200, { ok: false, code: 'off', error: 'file sharing is off on this Mac' });
    let parsed;
    try {
      parsed = parseAgentRequest(JSON.parse(body.body));
    } catch { /* not JSON */ }
    if (!parsed) return sendJson(res, 400, { ok: false, code: 'bad_request', error: 'invalid request' });
    try {
      return sendJson(res, 200, { ok: true, result: await deps.files.handleAgent(parsed) });
    } catch (err) {
      return sendJson(res, 200, { ok: false, ...describeError(err) });
    }
  }

  async function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    let rel: string;
    try {
      rel = decodeURIComponent(pathname);
    } catch {
      return sendText(res, 400, 'Bad Request');
    }
    if (rel.includes('\0')) return sendText(res, 400, 'Bad Request');
    const file = path.resolve(staticRoot, `.${path.sep}${rel}`);
    if (file !== staticRoot && !file.startsWith(staticRoot + path.sep)) return sendText(res, 404, 'Not Found');

    // Hidden files (dotfiles) are never served.
    const hidden = rel.split('/').some((seg) => seg.startsWith('.'));
    const st = hidden ? undefined : await fileStat(file);
    if (st && (await insideRoot(file))) {
      const immutable = rel.startsWith('/assets/');
      return sendFile(req, res, file, st, immutable ? 'public, max-age=31536000, immutable' : 'no-cache');
    }

    // SPA fallback.
    const index = path.join(staticRoot, 'index.html');
    const ist = await fileStat(index);
    if (!ist) {
      res.setHeader('Cache-Control', 'no-store');
      return sendHtml(res, 200, htmlPage('Claudetrol: web app not built',
        '<p>The server is running, but the web app hasn\'t been built yet.</p>'
        + '<p>Run <code>npm run build</code> and reload, or use <code>npm run dev:web</code> '
        + 'and open the Vite dev server on port 5173.</p>'));
    }
    return sendFile(req, res, index, ist, 'no-cache');
  }

  /** Resolve symlinks so a link inside web/dist can't point outside it. */
  async function insideRoot(file: string): Promise<boolean> {
    try {
      realRoot ??= await realpath(staticRoot);
      const real = await realpath(file);
      return real === realRoot || real.startsWith(realRoot + path.sep);
    } catch {
      return false;
    }
  }

  function sendFile(req: IncomingMessage, res: ServerResponse, file: string, st: import('node:fs').Stats, cache: string): void {
    res.writeHead(200, {
      'Content-Type': contentType(file),
      'Content-Length': st.size,
      'Cache-Control': cache,
      'Last-Modified': st.mtime.toUTCString(),
    });
    if (req.method === 'HEAD' || st.size === 0) {
      res.end();
      return;
    }
    // No further than the Content-Length, even if the file grows while it's being sent.
    // pipeline, not pipe: a client that goes away mid-download would otherwise leave the file open.
    pipeline(createReadStream(file, { end: st.size - 1 }), res, () => {});
  }

  return {
    server,
    async listenHook(socketPath) {
      if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH) throw new Error(`hook socket path is too long: ${socketPath}`);
      if (await socketIsLive(socketPath)) {
        throw new Error(`another Claudetrol server is already receiving hooks at ${socketPath}`);
      }
      await rm(socketPath, { force: true }); // stale socket from a run that didn't shut down cleanly
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error): void => reject(err);
        hookServer.once('error', onError);
        hookServer.listen(socketPath, () => {
          hookServer.off('error', onError);
          resolve();
        });
      });
      hookSocketPath = socketPath;
      await chmod(socketPath, 0o600);
    },
    listen(port, host) {
      return new Promise((resolve, reject) => {
        const onError = (err: Error): void => reject(err);
        server.once('error', onError);
        server.listen(port, host, () => {
          server.off('error', onError);
          resolve((server.address() as AddressInfo).port);
        });
      });
    },
    async close() {
      wsHandle.close();
      const closeOne = (srv: http.Server) => new Promise<void>((resolve) => {
        if (!srv.listening) {
          resolve();
          return;
        }
        srv.close(() => resolve());
        srv.closeAllConnections();
      });
      await Promise.all([closeOne(server), closeOne(hookServer)]);
      if (hookSocketPath) await rm(hookSocketPath, { force: true }).catch(() => {});
    },
  };
}
