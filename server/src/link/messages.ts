// P20: what two paired Macs say to each other over `POST /auth/link`. Each message names the host it was sent to and
// carries an HMAC, and so does each answer. A tunnel's old address may belong to a stranger later: they can't use what
// they receive there anywhere else, and can't answer as the Mac.
import { createHmac, randomBytes } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { safeEqual } from '../auth';
import { LINK_ID_RE, normalizePeerUrl } from '../config';
import { hostOf, isLoopbackHost } from '../hosts';
import type { Address, LinkSecret } from './types';

export const LINK_PATH = '/auth/link';
export const MAX_LINK_BODY = 4096;
/** The two clocks may differ by this much. */
export const CLOCK_WINDOW_MS = 5 * 60_000;
export const CLOCK_ERROR = 'The clocks of the two Macs differ by more than 5 minutes.';
const MAX_URL_CHARS = 200;
const REQUEST_DOMAIN = 'claudetrol-link-request-v1';
const ANSWER_DOMAIN = 'claudetrol-link-answer-v1';
const TUNNEL_HOST_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*\.trycloudflare\.com$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

export type LinkOp = 'signIn' | 'address' | 'remove';
const OPS: ReadonlySet<unknown> = new Set<LinkOp>(['signIn', 'address', 'remove']);

export interface LinkRequest {
  op: LinkOp;
  id: string;
  /** Host header the sender expects its target to see. */
  host: string;
  /** ms epoch, the sender's clock. */
  time: number;
  nonce: string;
  /** Where the sender is now, if it has a tunnel. */
  address?: Address;
}

export interface LinkReply {
  /** Absent on success. */
  error?: 'clock';
  /** The session cookie, `name=value`. It travels in Set-Cookie; the body's MAC covers it. */
  cookie?: string;
  /** With a loopback Host: the session's second secret (F18). */
  key?: string;
  address?: Address;
}

function mac(key: string, fields: readonly (string | number | null)[]): string {
  return createHmac('sha256', Buffer.from(key, 'hex')).update(JSON.stringify(fields)).digest('hex');
}
const requestMac = (key: string, r: LinkRequest): string => mac(key, [
  REQUEST_DOMAIN, r.op, r.id, r.host, r.time, r.nonce, r.address?.url ?? null, r.address?.at ?? null,
]);
const answerMac = (key: string, r: Pick<LinkRequest, 'op' | 'id' | 'nonce'>, a: LinkReply): string => mac(key, [
  ANSWER_DOMAIN, r.op, r.id, r.nonce, a.error ?? null, a.cookie ?? null, a.key ?? null, a.address?.url ?? null, a.address?.at ?? null,
]);

/**
 * An address another Mac may give for itself, as an origin: a quick tunnel, or plain http inside a private network.
 * Nothing else, so that a message can't point this Mac at any host its sender likes.
 */
export function linkUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > MAX_URL_CHARS) return undefined;
  const origin = normalizePeerUrl(raw);
  if (!origin) return undefined;
  const u = new URL(origin);
  if (u.protocol === 'https:') {
    return u.port === '' && u.hostname !== 'api.trycloudflare.com' && TUNNEL_HOST_RE.test(u.hostname) ? origin : undefined;
  }
  if (isLoopbackHost(u.host)) return origin;
  if (!isIPv4(u.hostname)) return undefined;
  const [a, b] = u.hostname.split('.').map(Number) as [number, number];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ? origin : undefined;
}

/** `now` is this Mac's clock. An address from the future would shut out every later one, so it doesn't count. */
export function usableAddress(a: Address | undefined, now: number): Address | undefined {
  const url = linkUrl(a?.url);
  return a && url && a.at <= now + CLOCK_WINDOW_MS ? { url, at: a.at } : undefined;
}

const parseObject = (body: string): Record<string, unknown> | undefined => {
  if (body.length > MAX_LINK_BODY) return undefined;
  try {
    const v: unknown = JSON.parse(body);
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
};

/** `undefined` when neither field is there, `null` when they're no address. */
function parseAddress(o: Record<string, unknown>): Address | undefined | null {
  if (o.url === undefined && o.at === undefined) return undefined;
  if (typeof o.url !== 'string' || o.url.length > MAX_URL_CHARS || !Number.isSafeInteger(o.at) || (o.at as number) <= 0) return null;
  return { url: o.url, at: o.at as number };
}

/** The request and its MAC, if `body` has the right shape. It proves nothing yet. */
export function parseRequest(body: string): { request: LinkRequest; mac: string } | undefined {
  const o = parseObject(body);
  if (!o || o.v !== 1 || !OPS.has(o.op)) return undefined;
  if (typeof o.id !== 'string' || !LINK_ID_RE.test(o.id)) return undefined;
  if (typeof o.host !== 'string' || o.host.length > 300 || !Number.isSafeInteger(o.time)) return undefined;
  if (typeof o.nonce !== 'string' || !LINK_ID_RE.test(o.nonce)) return undefined; // 32 hex characters, like an id
  if (typeof o.mac !== 'string' || !HEX64_RE.test(o.mac)) return undefined;
  const address = parseAddress(o);
  if (address === null) return undefined;
  return {
    request: { op: o.op as LinkOp, id: o.id, host: o.host, time: o.time as number, nonce: o.nonce, ...(address ? { address } : {}) },
    mac: o.mac,
  };
}

export const requestIsGenuine = (key: string, request: LinkRequest, given: string): boolean => safeEqual(given, requestMac(key, request));

/** Do both name the same host and port? */
export function sameHost(a: string, b: string | undefined): boolean {
  return b !== undefined && hostOf(a) !== undefined && a.toLowerCase() === b.toLowerCase();
}

export function buildRequest(link: LinkSecret, op: LinkOp, url: string, address: Address | undefined, now: number): { request: LinkRequest; body: string } {
  const request: LinkRequest = {
    op, id: link.id, host: new URL(url).host, time: now, nonce: randomBytes(16).toString('hex'), ...(address ? { address } : {}),
  };
  const { address: a, ...rest } = request;
  return { request, body: JSON.stringify({ v: 1, ...rest, ...(a ?? {}), mac: requestMac(link.key, request) }) };
}

/** The body of an answer. The cookie travels in its own header, so the body only proves it. */
export function buildAnswer(key: string, request: LinkRequest, a: LinkReply): object {
  return {
    v: 1, ok: a.error === undefined, ...(a.error ? { error: a.error } : {}), ...(a.key !== undefined ? { key: a.key } : {}),
    ...(a.address ?? {}), mac: answerMac(key, request, a),
  };
}

/** The answer, if it comes from the Mac that holds `key` and is for this very request. */
export function readAnswer(key: string, request: LinkRequest, body: string, cookie: string | undefined): LinkReply | undefined {
  const o = parseObject(body);
  if (!o || o.v !== 1 || typeof o.mac !== 'string' || !HEX64_RE.test(o.mac)) return undefined;
  const address = parseAddress(o);
  if (address === null || (o.error !== undefined && o.error !== 'clock')) return undefined;
  if (o.key !== undefined && (typeof o.key !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(o.key))) return undefined;
  const reply: LinkReply = {
    ...(o.error === 'clock' ? { error: 'clock' } : {}), ...(cookie !== undefined ? { cookie } : {}),
    ...(o.key !== undefined ? { key: o.key as string } : {}), ...(address ? { address } : {}),
  };
  return safeEqual(o.mac, answerMac(key, request, reply)) ? reply : undefined;
}
