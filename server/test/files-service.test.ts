// The transfer service against another Mac that answers whatever a test says. No network, nothing on disk.
import type { HostRequest, Transfer, TransfersMsg } from '@claudetrol/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalHost, NearbyReceive } from '../src/files/host';
import { createFilesService, type FilesService } from '../src/files/service';

const FP = 'A'.repeat(64);
const space = { free: 1e12, keepFree: 0, used: 0, cap: 1e9, available: 1e9, inbox: '/in' };
const manifest = { files: [{ name: 'a.txt', path: 'a.txt', size: 3, mtime: 1 }], bytes: 3, skipped: 0, fingerprint: FP };
const ticket = { id: 'tk', addresses: ['127.0.0.1'], port: 1234, fingerprint: FP };

type Answers = Partial<Record<HostRequest['op'], unknown>>;
let answers: Answers;
let asked: HostRequest[];
let service: FilesService;

/** Both Macs answer from the same table. */
const call = async (r: HostRequest): Promise<any> => {
  asked.push(r);
  const a = answers[r.op];
  return typeof a === 'function' ? a(r) : structuredClone(a);
};

beforeEach(() => {
  asked = [];
  answers = {
    'host.manifest': manifest, 'host.space': space, 'host.receive': ticket, 'host.push': { job: 'j' },
    'host.job': { state: 'done', done: 3 }, 'host.received': { saved: ['/in/a.txt'] }, 'host.release': {}, 'host.stop': {},
  };
  service = createFilesService({
    name: 'studio', call, requests: () => [], stop: async () => {}, pushNearby: () => 'j',
    discovery: { announce() {}, devices: () => [] },
  } as unknown as LocalHost);
  service.addRemote({ name: 'air', direct: true, device: () => ({ status: 'online' }), call: call as never });
});
afterEach(() => service.stop());

const send = async (): Promise<Transfer> => {
  const { transfer } = (await service.handle({ op: 'send', from: 'air', to: 'studio', paths: ['a.txt'] })) as { transfer: string };
  return vi.waitFor(() => {
    const t = service.snapshot().transfers.find((x) => x.id === transfer)!;
    expect(t.endedAt).toBeDefined();
    return t;
  });
};

describe("another Mac's answers (F60, F62)", () => {
  const file = (size: number, name = 'a') => ({ name, path: name, size });

  it('are used when well formed, with unknown fields dropped', async () => {
    answers['host.manifest'] = { ...manifest, later: true, files: [{ ...manifest.files[0], later: true }] };
    answers['host.receive'] = { ...ticket, later: true };
    expect(await send()).toMatchObject({ state: 'done', saved: ['/in/a.txt'] });
    expect(asked.find((r) => r.op === 'host.push')).toEqual({ op: 'host.push', files: manifest.files, ticket });
  });

  it.each([
    ['a negative size', { ...manifest, files: [file(9e14), file(-9.0005e14, 'b')], bytes: -5e10 }],
    ['a fraction', { ...manifest, files: [file(1.5)], bytes: 1.5 }],
    ['an unsafe size', { ...manifest, files: [file(2 ** 60)], bytes: 2 ** 60 }],
    ['an unsafe total', { ...manifest, files: [file(2 ** 52), file(2 ** 52, 'b'), file(2 ** 52, 'c')], bytes: 3 * 2 ** 52 }],
    ['a total that is not the sum', { ...manifest, bytes: 2 }],
    ['a name that is not a string', { ...manifest, files: [{ name: { split: 1 }, path: 'a', size: 3 }] }],
    ['no fingerprint', { ...manifest, fingerprint: 5 }],
  ])('refuses a manifest with %s before anything is reserved', async (_what, bad) => {
    answers['host.manifest'] = bad;
    await expect(service.handle({ op: 'send', from: 'air', to: 'studio', paths: ['a'] })).rejects.toThrow("answer this Mac can't use");
    expect(asked.map((r) => r.op)).toEqual(['host.manifest']);
  });

  it('refuses a bad ticket', async () => {
    answers['host.receive'] = { ...ticket, port: -1 };
    expect(await send()).toMatchObject({ state: 'failed', error: "studio sent an answer this Mac can't use" });
    expect(asked.some((r) => r.op === 'host.push')).toBe(false);
  });

  it.each(['host.job', 'host.received', 'host.push'] as const)('keeps nothing of the wrong type from %s', async (op) => {
    answers[op] = { job: {}, state: { toString: 1 }, done: {}, saved: [{ toString: 1 }] };
    const t = await send();
    expect(t.state).toBe('failed');
    expect(t.saved).toBeUndefined();
    expect(t.done).toBe(op === 'host.received' ? 3 : 0);
  });

  it('keeps the note of a transfer only partly taken, and what was really sent (F56)', async () => {
    answers['host.job'] = { state: 'done', done: 1, error: 'it took only 1 of 2 files' };
    expect(await send()).toMatchObject({ state: 'done', done: 1, bytes: 3, error: 'it took only 1 of 2 files' });
    answers['host.job'] = { state: 'done', done: 1 };
    const whole = await send();
    expect(whole).toMatchObject({ state: 'done', done: 3 });
    expect(whole.error).toBeUndefined();
  });

  it('keeps only a clean string as the reason a transfer failed', async () => {
    answers['host.job'] = { state: 'failed', done: 0, error: 'x' };
    answers['host.release'] = { error: { toString: 1 } };
    expect((await send()).error).toBe('x');
    answers['host.release'] = { error: `bad\n\u202enews${'!'.repeat(900)}` };
    const { error } = await send(); // F55
    expect(error).not.toMatch(/[\n\u202e]/);
    expect(error).toHaveLength(500);
  });
});

const theirs = (id: string, over: Partial<Transfer> = {}): Transfer =>
  ({ id, from: 'x', to: 'y', title: 't', files: 1, bytes: 1, done: 1, state: 'done', by: 'agent', startedAt: 9e15, endedAt: 9e15, ...over });
const remote = (name: string, msg: Partial<TransfersMsg>): void => service.addRemote({
  name, device: () => ({ status: 'online' }), call: call as never,
  transfers: () => ({ t: 'transfers', self: name, transfers: [], requests: [], ...msg }),
});
const nearby = (over: Partial<NearbyReceive> = {}): NearbyReceive =>
  ({ id: 'near', device: 'Phone', names: ['n'], files: 1, bytes: 1, done: 0, cancel() {}, ...over });

describe('the transfer list', () => {
  it('keeps our running transfers, and caps what another Mac adds (F65)', () => {
    service.nearbyReceive(nearby());
    const asks = Array.from({ length: 30 }, (_, i) => ({ id: `r${i}`, host: 'x', device: 'd', names: [], files: 1, bytes: 1, expiresAt: 1 }));
    for (const name of ['m1', 'm2', 'm3']) {
      remote(name, { transfers: Array.from({ length: 60 }, (_, i) => theirs(`p${i}`)), requests: asks });
    }
    const snap = service.snapshot();
    expect(snap.transfers).toHaveLength(50);
    expect(snap.transfers.some((t) => t.id === 'near')).toBe(true);
    expect(snap.transfers.filter((t) => t.id.startsWith('m1:'))).toHaveLength(20);
    expect(snap.requests).toHaveLength(12);
  });

  it("shows another Mac's running transfers ahead of its finished ones", () => {
    remote('m1', { transfers: [...Array.from({ length: 30 }, (_, i) => theirs(`p${i}`)), theirs('run', { state: 'sending', startedAt: 1, endedAt: undefined })] });
    expect(service.snapshot().transfers.map((t) => t.id)).toContain('m1:run');
  });

  it('counts a transfer the nearby sender cancels as cancelled (T2-1)', () => {
    service.nearbyReceive(nearby({ ended: { error: 'cancelled by the sender', saved: [] } }));
    expect(service.snapshot().transfers[0]).toMatchObject({ state: 'cancelled', error: 'cancelled by the sender' });
  });

  it('cleans and limits a title and a reason from a nearby device (F55)', () => {
    service.nearbyReceive(nearby({ names: [`a\n\u202e${'b'.repeat(3000)}/c`, 'd'], ended: { error: 'no\u001b[2J', saved: [] } }));
    const [t] = service.snapshot().transfers;
    expect(t!.title).not.toMatch(/[\n\u202e]/);
    expect(t!.title).toMatch(/^a {2}b+ and 1 more$/);
    expect(t!.title.length).toBeLessThanOrEqual(131);
    expect(t!.error).toBe('no [2J');
  });
});

describe('a transfer list of bounded size (F80)', () => {
  const huge = Array.from({ length: 4000 }, (_, i) => `/in/${i}/${'x'.repeat(4000)}`);

  it('keeps only a little of a long `saved` list from another Mac', async () => {
    answers['host.received'] = { saved: huge };
    const t = await send();
    expect(t.state).toBe('done');
    expect(t.saved!.join('').length).toBeLessThanOrEqual(32_000);
    expect(t.saved!.length).toBeGreaterThan(0);
  });

  it('stays small however much several Macs and a nearby device put in it', () => {
    service.nearbyReceive(nearby({ ended: { saved: huge } }));
    for (const name of ['m1', 'm2', 'm3']) remote(name, { transfers: Array.from({ length: 20 }, (_, i) => theirs(`p${i}`, { saved: huge })) });
    expect(JSON.stringify(service.snapshot()).length).toBeLessThan(2_000_000);
  });

  it('a list that cannot be built does not end the process', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers(); // before the service schedules anything
    const own = createFilesService({ name: 'studio', requests: () => [], stop: async () => {} } as unknown as LocalHost);
    try {
      own.addRemote({
        name: 'bad', device: () => ({ status: 'online' }), call: call as never,
        transfers: () => { throw new RangeError('Invalid string length'); },
      });
      expect(() => vi.advanceTimersByTime(1000)).not.toThrow();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Invalid string length'));
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
    }
  });
});

describe('sends for a shared peer (F83)', () => {
  const push = { op: 'host.push', files: manifest.files, ticket } as const;

  it('are capped below what this Mac may run, and free up as they end', async () => {
    let n = 0;
    const running = new Set<string>();
    answers['host.push'] = () => { const job = `j${n++}`; running.add(job); return { job }; };
    answers['host.job'] = (r: { job: string }) => ({ state: running.has(r.job) ? 'sending' : 'done', done: 0 });
    const all = await Promise.allSettled(Array.from({ length: 12 }, () => service.handleHost(push, true)));
    expect(all.filter((r) => r.status === 'fulfilled')).toHaveLength(8);
    expect(running.size).toBe(8);
    await expect(service.handleHost(push, false)).resolves.toBeDefined(); // ours still start
    running.delete('j0');
    await expect(service.handleHost(push, true)).resolves.toBeDefined();
    await expect(service.handleHost(push, true)).rejects.toThrow('too many transfers');
  });
});
