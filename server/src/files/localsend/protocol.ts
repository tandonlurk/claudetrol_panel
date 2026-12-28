// The parts of the LocalSend v2 protocol (https://github.com/localsend/protocol) that Claudetrol speaks.
import { networkInterfaces } from 'node:os';

export const API = '/api/localsend/v2';
export const LOCALSEND_PORT = 53317;
export const MULTICAST_GROUP = '224.0.0.167';
export const VERSION = '2.1';
/** Our deviceModel: Macs running Claudetrol are listed as hosts, so discovery leaves them out. */
export const MODEL = 'Claudetrol';

export interface DeviceInfo {
  alias: string;
  version: string;
  deviceModel?: string;
  deviceType?: string;
  fingerprint: string;
  port: number;
  protocol: 'https' | 'http';
  download: boolean;
}

export interface FileDto {
  id: string;
  fileName: string;
  size: number;
  fileType: string;
  sha256?: string;
  preview?: string;
  metadata?: { modified?: string; accessed?: string };
}

export function parseInfo(v: unknown): DeviceInfo | undefined {
  const o = v as Partial<Record<keyof DeviceInfo, unknown>> | null;
  if (!o || typeof o !== 'object' || typeof o.alias !== 'string' || typeof o.fingerprint !== 'string') return undefined;
  const port = o.port ?? LOCALSEND_PORT;
  if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) return undefined;
  return {
    // Shown where a name is expected, and used as a folder name: it must not read as a path (F50).
    alias: cleanText(o.alias.slice(0, 256).replace(/[/\\]/g, '_'), 64) || 'device',
    version: typeof o.version === 'string' ? o.version.slice(0, 16) : '2.0',
    ...(typeof o.deviceModel === 'string' ? { deviceModel: cleanText(o.deviceModel, 64) } : {}),
    ...(typeof o.deviceType === 'string' ? { deviceType: o.deviceType.slice(0, 16) } : {}),
    fingerprint: o.fingerprint.slice(0, 128).toUpperCase(),
    port: port as number,
    protocol: o.protocol === 'http' ? 'http' : 'https',
    download: false,
  };
}

/** One line of someone else's text: no control characters, no bidi tricks. */
export function cleanText(s: string, max: number): string {
  // Cut before spreading: `s` can be megabytes.
  return [...s.slice(0, max * 4).replace(/[\0-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').trim()].slice(0, max).join('');
}

/** Offered files by id, or undefined if any of them is malformed. */
export function parseFiles(v: unknown, max: number): Map<string, FileDto> | undefined {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return undefined;
  const entries = Object.entries(v as Record<string, unknown>);
  if (!entries.length || entries.length > max) return undefined;
  const out = new Map<string, FileDto>();
  for (const [id, raw] of entries) {
    const f = raw as Partial<Record<keyof FileDto, unknown>> | null;
    if (!f || typeof f !== 'object' || typeof f.fileName !== 'string' || !f.fileName || f.fileName.length > 4096) return undefined;
    if (!Number.isSafeInteger(f.size) || (f.size as number) < 0) return undefined;
    const modified = (f.metadata as { modified?: unknown } | undefined)?.modified;
    out.set(id, {
      id, fileName: f.fileName, size: f.size as number,
      fileType: typeof f.fileType === 'string' ? f.fileType : 'application/octet-stream',
      ...(typeof f.sha256 === 'string' && /^[0-9a-fA-F]{64}$/.test(f.sha256) ? { sha256: f.sha256.toLowerCase() } : {}),
      ...(typeof f.preview === 'string' ? { preview: f.preview } : {}),
      ...(typeof modified === 'string' ? { metadata: { modified } } : {}),
    });
  }
  return out;
}

/** This Mac's addresses that another device could reach. */
export function lanAddresses(): string[] {
  const out = Object.values(networkInterfaces()).flat()
    .filter((a) => a !== undefined && !a.internal && a.family === 'IPv4' && !a.address.startsWith('169.254.'))
    .map((a) => a!.address);
  return out.length ? out : ['127.0.0.1']; // offline: only this Mac itself (tests)
}

/** "::ffff:192.168.1.5" -> "192.168.1.5" */
export const plainIp = (ip: string | undefined): string => (ip ?? '').replace(/^::ffff:/, '');
