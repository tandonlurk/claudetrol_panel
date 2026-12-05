// Host allow-list (SECURITY-REVIEW F10). A DNS-rebinding page reaches 127.0.0.1 with its own domain in
// the Host header, so any request whose Host isn't one of ours gets 421 before anything else runs.
import { hostname as osHostname } from 'node:os';
import { isIP } from 'node:net';

export interface HostPolicy {
  /** True when the Host header names this server (loopback, the bind address, or an added host). */
  allows(hostHeader: string | undefined): boolean;
  /** Allow one more exact hostname, e.g. the quick tunnel's `xyz.trycloudflare.com` once it's known. */
  addHost(hostname: string): void;
}

export interface HostPolicyOptions {
  /** The address the server binds (`--host`). Wildcards (0.0.0.0, ::) allow IP-literal Hosts. */
  bindHost: string;
  /** Extra exact hostnames to allow from the start. */
  extraHosts?: string[];
}

const LOOPBACK_NAMES = ['localhost', '127.0.0.1', '::1'];
const WILDCARDS = new Set(['0.0.0.0', '::', '[::]']);

/** Lowercased hostname of a Host header (IPv6 without brackets), or undefined if it isn't a plain host[:port]. */
export function hostOf(hostHeader: string | undefined): string | undefined {
  if (!hostHeader || hostHeader.length > 300 || /[\s/\\?#@]/.test(hostHeader)) return undefined;
  let url: URL;
  try {
    url = new URL(`http://${hostHeader}`);
  } catch {
    return undefined;
  }
  const h = url.hostname.toLowerCase();
  if (!h) return undefined;
  return h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h;
}

function normalize(name: string): string {
  const n = name.trim().toLowerCase();
  return n.startsWith('[') && n.endsWith(']') ? n.slice(1, -1) : n;
}

export function createHostPolicy(opts: HostPolicyOptions): HostPolicy {
  const allowed = new Set(LOOPBACK_NAMES);
  const bind = normalize(opts.bindHost);
  const wildcard = WILDCARDS.has(opts.bindHost.trim()) || WILDCARDS.has(bind);
  if (!wildcard && bind) allowed.add(bind);
  if (wildcard) {
    // On the LAN the phone uses the Mac's IP or its Bonjour name. IP literals can't be DNS-rebound
    // (a rebinding page's Host is always a domain name), so any IP literal is fine here.
    const name = normalize(osHostname());
    if (name) {
      allowed.add(name);
      allowed.add(name.endsWith('.local') ? name : `${name}.local`);
    }
  }
  for (const h of opts.extraHosts ?? []) allowed.add(normalize(h));

  return {
    allows(hostHeader) {
      const h = hostOf(hostHeader);
      if (h === undefined) return false;
      if (allowed.has(h)) return true;
      return wildcard && isIP(h) !== 0;
    },
    addHost(name) {
      const n = normalize(name);
      if (n) allowed.add(n);
    },
  };
}
