import { hostname } from 'node:os';
import { describe, expect, it } from 'vitest';
import { createHostPolicy, hostOf, isLoopbackHost } from '../src/hosts';

describe('hostOf', () => {
  it('extracts the lowercased hostname and drops the port', () => {
    expect(hostOf('LocalHost:7777')).toBe('localhost');
    expect(hostOf('127.0.0.1')).toBe('127.0.0.1');
    expect(hostOf('[::1]:5173')).toBe('::1');
    expect(hostOf('abc-def.trycloudflare.com')).toBe('abc-def.trycloudflare.com');
  });

  it('rejects anything that is not a plain host[:port]', () => {
    for (const h of [undefined, '', ' ', 'localhost@evil.example', 'user:pw@localhost', 'localhost/x', 'local host',
      'localhost?x', 'localhost#x', 'localhost\\x', 'localhost:notaport', 'x'.repeat(301)]) {
      expect(hostOf(h), JSON.stringify(h)).toBeUndefined();
    }
  });
});

describe('isLoopbackHost (SECURITY-REVIEW F18)', () => {
  it('is true for every spelling of this Mac\'s loopback, on any port', () => {
    for (const h of ['localhost', 'LOCALHOST:5173', 'localhost.:7777', 'app.localhost', '127.0.0.1:7777', '127.8.9.10',
      '127.1', '[::1]:7777', '[0:0:0:0:0:0:0:1]', '[::ffff:127.0.0.1]:7777']) {
      expect(isLoopbackHost(h), h).toBe(true);
    }
  });

  it('is false for other hosts, look-alikes and junk', () => {
    for (const h of [undefined, '', 'abc.trycloudflare.com', '192.168.1.20:7777', '[fe80::1]', '[::ffff:10.0.0.1]',
      'localhost.attacker.example', '127.0.0.1.nip.io', 'notlocalhost', 'localhost@evil.example', 'mac.local']) {
      expect(isLoopbackHost(h), String(h)).toBe(false);
    }
  });
});

describe('createHostPolicy', () => {
  it('loopback bind: only loopback names, on any port', () => {
    const p = createHostPolicy({ bindHost: '127.0.0.1' });
    for (const h of ['localhost', 'localhost:5173', '127.0.0.1:7777', '[::1]:7777', 'LOCALHOST:1']) expect(p.allows(h), h).toBe(true);
    for (const h of ['rebind.attacker.example', 'localhost.attacker.example', '127.0.0.1.nip.io', '10.0.0.5', '127.0.0.2',
      'abc.trycloudflare.com', undefined]) {
      expect(p.allows(h), String(h)).toBe(false);
    }
  });

  it('a specific --host is allowed too', () => {
    const p = createHostPolicy({ bindHost: '192.168.1.20' });
    expect(p.allows('192.168.1.20:7777')).toBe(true);
    expect(p.allows('192.168.1.21:7777')).toBe(false);
    expect(createHostPolicy({ bindHost: '::1' }).allows('[::1]:7777')).toBe(true);
  });

  it('wildcard bind (LAN): IP literals and this Mac\'s name, never other domain names', () => {
    const p = createHostPolicy({ bindHost: '0.0.0.0' });
    expect(p.allows('192.168.1.20:7777')).toBe(true);
    expect(p.allows('[fe80::1]:7777')).toBe(true);
    const me = hostname().toLowerCase();
    expect(p.allows(`${me.endsWith('.local') ? me : `${me}.local`}:7777`)).toBe(true);
    expect(p.allows('rebind.attacker.example')).toBe(false);
    expect(createHostPolicy({ bindHost: '::' }).allows('10.0.0.5')).toBe(true);
  });

  it('removeHost drops an added name (a dead tunnel), never the server\'s own', () => {
    const p = createHostPolicy({ bindHost: '192.168.1.20' });
    p.addHost('old-one.trycloudflare.com');
    p.addHost('new-one.trycloudflare.com');
    p.removeHost('Old-One.trycloudflare.com');
    expect(p.allows('old-one.trycloudflare.com')).toBe(false);
    expect(p.allows('new-one.trycloudflare.com')).toBe(true);
    for (const own of ['localhost', '127.0.0.1', '::1', '192.168.1.20']) p.removeHost(own);
    for (const h of ['localhost:1', '127.0.0.1:1', '[::1]:1', '192.168.1.20:1']) expect(p.allows(h), h).toBe(true);
    // Adding and removing one of the server's own names leaves it allowed.
    p.addHost('localhost');
    p.removeHost('localhost');
    expect(p.allows('localhost')).toBe(true);
  });

  it('addHost allows one exact name (the tunnel), not its siblings', () => {
    const p = createHostPolicy({ bindHost: '127.0.0.1' });
    p.addHost('Abc-Def.trycloudflare.com');
    expect(p.allows('abc-def.trycloudflare.com')).toBe(true);
    expect(p.allows('abc-def.trycloudflare.com:443')).toBe(true);
    expect(p.allows('other.trycloudflare.com')).toBe(false);
    expect(createHostPolicy({ bindHost: '127.0.0.1', extraHosts: ['x.example'] }).allows('x.example')).toBe(true);
  });
});
