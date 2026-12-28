// P16: strict validation of file requests, whichever way they come in. Unknown fields are dropped.
import {
  MAX_TRANSFER_FILES, type FilesRequest, type HostRequest, type JobStatus, type Manifest, type ManifestFile,
  type SpaceInfo, type Ticket,
} from '@claudetrol/shared';
import { FINGERPRINT_RE } from '../config';
import type { AgentRequest } from './service';

const MAX_PATHS = 200;
const str = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max && !v.includes('\0');
const id = (v: unknown): v is string => str(v, 200) && v !== '';
const p = (v: unknown): v is string => str(v, 4096);
const size = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const paths = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.length <= MAX_PATHS && v.every(p);
const list = <T>(v: unknown, ok: (x: Record<string, unknown>) => T | undefined): T[] | undefined => {
  if (!Array.isArray(v) || !v.length || v.length > MAX_TRANSFER_FILES) return undefined;
  const out: T[] = [];
  for (const x of v) {
    const y = typeof x === 'object' && x !== null ? ok(x as Record<string, unknown>) : undefined;
    if (y === undefined) return undefined;
    out.push(y);
  }
  return out;
};
const obj = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : {});

const manifestFile = (f: Record<string, unknown>): ManifestFile | undefined => (p(f.name) && f.name && p(f.path) && size(f.size)
  ? { name: f.name as string, path: f.path, size: f.size, ...(size(f.mtime) && f.mtime < 8.64e15 ? { mtime: f.mtime } : {}) } : undefined);

export function parseTicket(v: unknown): Ticket | undefined {
  const t = obj(v);
  const ok = id(t.id) && Array.isArray(t.addresses) && t.addresses.length > 0 && t.addresses.length <= 32
    && t.addresses.every((a) => typeof a === 'string' && /^[0-9a-fA-F.:]{2,45}$/.test(a))
    && Number.isInteger(t.port) && (t.port as number) > 0 && (t.port as number) < 65536
    && typeof t.fingerprint === 'string' && FINGERPRINT_RE.test(t.fingerprint);
  return ok ? { id: t.id as string, addresses: t.addresses as string[], port: t.port as number, fingerprint: t.fingerprint as string } : undefined;
}

// What another Mac answers is checked like what it asks (F60, F62): wrong types and unsafe numbers are refused,
// unknown fields dropped.

export function parseManifest(v: unknown): Manifest | undefined {
  const r = obj(v);
  const files = list(r.files, manifestFile);
  if (!files || typeof r.fingerprint !== 'string' || !FINGERPRINT_RE.test(r.fingerprint)) return undefined;
  const bytes = files.reduce((n, f) => n + f.size, 0);
  if (!size(bytes) || r.bytes !== bytes) return undefined;
  return { files, bytes, skipped: size(r.skipped) ? r.skipped : 0, fingerprint: r.fingerprint };
}

export function parseSpace(v: unknown): SpaceInfo | undefined {
  const r = obj(v);
  const n = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0;
  const { free, keepFree, used, cap, available, inbox } = r;
  return n(free) && n(keepFree) && n(used) && n(cap) && n(available) && p(inbox)
    ? { free, keepFree, used, cap, available, inbox } : undefined;
}

export function parseJob(v: unknown): { job: string } | undefined {
  const { job } = obj(v);
  return id(job) ? { job } : undefined;
}

export function parseJobStatus(v: unknown): JobStatus | undefined {
  const { state, done, error } = obj(v);
  if (!str(state, 16)) return undefined;
  return { state: state as JobStatus['state'], done: size(done) ? done : 0, ...(typeof error === 'string' ? { error } : {}) };
}

/** `saved` is top-level paths only. Every listed transfer keeps one and they are all sent out together, so it's bounded (F80). */
export function capSaved(saved: string[]): string[] {
  let room = 32_000;
  return saved.slice(0, MAX_PATHS).filter((s) => (room -= s.length) >= 0);
}

export function parseReceived(v: unknown): { saved: string[] } | undefined {
  const { saved } = obj(v);
  return Array.isArray(saved) && saved.length <= MAX_TRANSFER_FILES && saved.every(p) ? { saved: capSaved(saved) } : undefined;
}

export function parseRelease(v: unknown): { error?: string } {
  const { error } = obj(v);
  return typeof error === 'string' ? { error } : {};
}

/** A request from the app (`devices`, `send`, …), or undefined. */
export function parseFilesRequest(v: unknown): FilesRequest | undefined {
  const r = obj(v);
  switch (r.op) {
    case 'devices': return { op: r.op };
    case 'list': case 'remove': return id(r.host) && p(r.path) ? { op: r.op, host: r.host, path: r.path } : undefined;
    case 'search': return id(r.host) && str(r.query, 200) ? { op: r.op, host: r.host, query: r.query } : undefined;
    case 'space': return id(r.host) ? { op: r.op, host: r.host } : undefined;
    case 'check': case 'send':
      return id(r.from) && id(r.to) && paths(r.paths) ? { op: r.op, from: r.from, to: r.to, paths: r.paths } : undefined;
    case 'cancel': return id(r.transfer) ? { op: r.op, transfer: r.transfer } : undefined;
    case 'answer':
      return id(r.request) && (r.answer === 'accept' || r.answer === 'always' || r.answer === 'decline')
        ? { op: r.op, request: r.request, answer: r.answer } : undefined;
    default: return undefined;
  }
}

/** A request from another Mac's server (`host.*`), or undefined. */
export function parseHostRequest(v: unknown): HostRequest | undefined {
  const r = obj(v);
  switch (r.op) {
    case 'host.space': return { op: r.op };
    case 'host.list': case 'host.remove': return p(r.path) ? { op: r.op, path: r.path } : undefined;
    case 'host.search': return str(r.query, 200) ? { op: r.op, query: r.query } : undefined;
    case 'host.manifest': return paths(r.paths) ? { op: r.op, paths: r.paths } : undefined;
    case 'host.receive': {
      const files = list(r.files, (f) => (p(f.name) && f.name && size(f.size) ? { name: f.name as string, size: f.size } : undefined));
      return files && id(r.from) && typeof r.fingerprint === 'string' && FINGERPRINT_RE.test(r.fingerprint)
        ? { op: r.op, from: r.from, fingerprint: r.fingerprint, files } : undefined;
    }
    case 'host.received': case 'host.release': return id(r.ticket) ? { op: r.op, ticket: r.ticket } : undefined;
    case 'host.push': {
      const files = list(r.files, manifestFile);
      const ticket = parseTicket(r.ticket);
      return files && ticket ? { op: r.op, files, ticket } : undefined;
    }
    case 'host.job': case 'host.stop': return id(r.job) ? { op: r.op, job: r.job } : undefined;
    default: return undefined;
  }
}

/** A request from an agent on this Mac: looking around and fetching, nothing else. */
export function parseAgentRequest(v: unknown): AgentRequest | undefined {
  const r = obj(v);
  if (r.op === 'get') return id(r.host) && p(r.path) && r.path ? { op: r.op, host: r.host, path: r.path } : undefined;
  if (r.op === 'transfer') return id(r.transfer) ? { op: r.op, transfer: r.transfer } : undefined;
  const f = parseFilesRequest(v);
  return f && (f.op === 'devices' || f.op === 'list' || f.op === 'search' || f.op === 'space') ? f : undefined;
}
