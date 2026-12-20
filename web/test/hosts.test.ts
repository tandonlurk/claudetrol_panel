import { describe, expect, it } from 'vitest';
import type { HostInfo } from '@claudetrol/shared';
import { decorFor, decorKey, sanitizeDecorMap } from '../src/lib/decor';
import { hostProblems, paneTarget, statusPhrase } from '../src/lib/hosts';

const hosts: HostInfo[] = [
  { name: 'studio', local: true, status: 'online' },
  { name: 'air', status: 'offline', error: 'connection refused' },
];

describe('host labels', () => {
  it('names the Mac only when there are several', () => {
    expect(paneTarget({ target: '0:1.2' }, hosts)).toBe('studio · 0:1.2');
    expect(paneTarget({ target: '0:1.2', host: 'air' }, hosts)).toBe('air · 0:1.2');
    expect(paneTarget({ target: '0:1.2' }, [hosts[0]!])).toBe('0:1.2');
    expect(paneTarget({ target: '0:1.2' }, [])).toBe('0:1.2');
  });
  it('lists the Macs that are down', () => {
    expect(hostProblems(hosts).map((h) => h.name)).toEqual(['air']);
    expect(statusPhrase(hosts[1]!)).toBe('offline: connection refused');
    expect(statusPhrase({ name: 'x', status: 'unauthorized' })).toBe('refused the token');
  });
});

describe('decor on two Macs', () => {
  it('stores a peer pane under its Mac, so the same target on another Mac is a different pane', () => {
    const local = { id: '%1', target: '0:1.1' };
    const remote = { id: 'air:%1', target: '0:1.1', host: 'air' };
    expect(decorKey(local)).toBe('0:1.1');
    expect(decorKey(remote)).toBe('air|0:1.1');
    const map = { [decorKey(remote)]: { symbol: 'A', pane: remote.id } };
    expect(decorFor(map, remote)?.symbol).toBe('A');
    expect(decorFor(map, local)).toBeUndefined();
    expect(sanitizeDecorMap(map)).toEqual(map);
  });
});
