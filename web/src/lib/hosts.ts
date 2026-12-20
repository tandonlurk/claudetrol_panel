// P15: which Mac a pane is on. Panes on the server's own Mac carry no `host`; the hosts list names that Mac.
import type { HostInfo, PaneInfo } from '@claudetrol/shared';

/** More than one Mac behind the pane list: only then do labels show where a pane is. */
export const multiHost = (hosts: readonly HostInfo[]): boolean => hosts.length > 1;

/** The Mac a pane is on, by name. */
export function hostName(pane: Pick<PaneInfo, 'host'>, hosts: readonly HostInfo[]): string | undefined {
  return pane.host ?? hosts.find((h) => h.local)?.name;
}

/** Target for display: "air · 0:1.2" with several Macs, plain "0:1.2" with one. */
export function paneTarget(pane: Pick<PaneInfo, 'host' | 'target'>, hosts: readonly HostInfo[]): string {
  const name = multiHost(hosts) ? hostName(pane, hosts) : undefined;
  return name ? `${name} · ${pane.target}` : pane.target;
}

/** Hosts that are not reachable right now, with why. */
export function hostProblems(hosts: readonly HostInfo[]): HostInfo[] {
  return hosts.filter((h) => !h.local && h.status !== 'online');
}

export function statusPhrase(h: HostInfo): string {
  if (h.status === 'connecting') return 'connecting…';
  if (h.status === 'unauthorized') return 'refused the token';
  return h.error ? `offline: ${h.error}` : 'offline';
}
