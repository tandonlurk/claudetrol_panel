// P16 in the mock: two Macs with a small made-up home folder, one offline Mac, and an iPhone nearby.
import type {
  FileDevice, FileEntry, FilesErrorCode, FilesRequest, HostRequest, IncomingRequest, ServerMsg, SpaceInfo, Transfer, TransfersMsg,
} from '@claudetrol/shared';

interface Dir { [name: string]: Dir | number }
type Reply = { ok: true; result: unknown } | { ok: false; code: FilesErrorCode; error: string };

const INBOX = 'claudetrol-inbox';
const HOMES: Record<string, Dir> = {
  studio: {
    Desktop: { 'Screenshot 2026-12-20.png': 1_840_221, 'pitch deck.key': 48_200_000 },
    Documents: { 'budget 2026.xlsx': 88_410, 'lease.pdf': 1_204_118, Taxes: { '2025 return.pdf': 902_114 } },
    dev: { claudetrol_panel: { 'README.md': 9718, 'package.json': 851 }, 'ledger-api': { 'main.py': 4410 } },
    Movies: { 'party.mov': 3_400_000_000 },
    [INBOX]: { air: { 'notes.md': 2210, 'dataset.parquet': 1_900_000_000 } },
  },
  air: {
    Desktop: { 'a file with a really quite long name that has to be cut off somewhere.pdf': 220_113 },
    Documents: { 'thesis.docx': 4_410_000, 'recipes.txt': 3120 },
    Downloads: { 'xcode.xip': 3_100_000_000 },
    [INBOX]: {},
  },
};
const DEVICES: FileDevice[] = [
  { id: 'studio', name: 'studio', kind: 'mac', local: true, status: 'online' },
  { id: 'air', name: 'air', kind: 'mac', status: 'online' },
  { id: 'mini', name: 'mini', kind: 'mac', status: 'offline', error: 'timed out' },
  { id: 'near:AB', name: 'Landon’s iPhone', kind: 'nearby', status: 'online' },
];

const fail = (code: FilesErrorCode, error: string): Reply => ({ ok: false, code, error });
const bytesOf = (n: Dir | number): number => (typeof n === 'number' ? n : Object.values(n).reduce<number>((a, x) => a + bytesOf(x), 0));
const countOf = (n: Dir | number): number => (typeof n === 'number' ? 1 : Object.values(n).reduce<number>((a, x) => a + countOf(x), 0));
const at = (host: string, path: string): Dir | number | undefined =>
  path.split('/').filter(Boolean).reduce<Dir | number | undefined>((d, p) => (typeof d === 'object' ? d[p] : undefined), HOMES[host]);

export class MockFiles {
  private transfers: Transfer[] = [];
  private requests: IncomingRequest[] = [];
  private n = 0;

  constructor(
    private readonly push: (msg: ServerMsg) => void,
    private readonly later: (ms: number, fn: () => void) => void,
    private readonly full: boolean,
  ) {}

  snapshot(): TransfersMsg {
    return { t: 'transfers', self: 'studio', transfers: this.transfers.map((t) => ({ ...t })), requests: [...this.requests] };
  }

  private space(host: string): SpaceInfo {
    const used = bytesOf(HOMES[host]![INBOX]!);
    const cap = 20e9;
    const free = this.full && host === 'air' ? 10.6e9 : 310e9;
    return { free, keepFree: 10e9, used, cap, available: Math.max(0, Math.min(free - 10e9, cap - used)), inbox: `/Users/dev/${INBOX}` };
  }

  private entry(name: string, path: string, n: Dir | number): FileEntry {
    const dir = typeof n === 'object';
    return { name, path, dir, size: dir ? 0 : n, mtime: Date.UTC(2026, 11, 1 + (name.length % 24), 9) };
  }

  handle(req: FilesRequest | HostRequest): Reply {
    switch (req.op) {
      case 'devices': return { ok: true, result: DEVICES };
      case 'space': return { ok: true, result: this.space(req.host) };
      case 'list': {
        if (req.host === 'mini') return fail('offline', 'mini is offline');
        const d = at(req.host, req.path);
        if (typeof d !== 'object') return fail('not_found', 'not found');
        const entries = Object.entries(d).map(([k, v]) => this.entry(k, req.path ? `${req.path}/${k}` : k, v));
        entries.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
        return { ok: true, result: { path: req.path, entries, hidden: req.path ? 0 : 14 } };
      }
      case 'search': {
        const out: FileEntry[] = [];
        const walk = (d: Dir, base: string): void => {
          for (const [k, v] of Object.entries(d)) {
            const p = base ? `${base}/${k}` : k;
            if (k.toLowerCase().includes(req.query.toLowerCase())) out.push(this.entry(k, p, v));
            if (typeof v === 'object') walk(v, p);
          }
        };
        walk(HOMES[req.host] ?? {}, '');
        return { ok: true, result: { entries: out } };
      }
      case 'check': case 'send': {
        const picked = req.paths.map((p) => at(req.from, p)).filter((n) => n !== undefined);
        const bytes = picked.reduce<number>((a, n) => a + bytesOf(n), 0);
        const files = picked.reduce<number>((a, n) => a + countOf(n), 0);
        const space = req.to.startsWith('near:') ? undefined : this.space(req.to);
        const fits = !space || bytes <= space.available;
        const reason = fits ? undefined : `Not enough room on ${req.to}: this needs ${(bytes / 1e9).toFixed(1)} GB and ${(space!.available / 1e9).toFixed(1)} GB is available (11 GB free on the disk, 10 GB of it kept free).`;
        if (req.op === 'check') return { ok: true, result: { files, bytes, skipped: 0, fits, ...(reason ? { reason } : {}), ...(space ? { space } : {}) } };
        if (reason) return fail('no_space', reason);
        const id = `t${++this.n}`;
        const tops = req.paths.map((p) => p.split('/').pop()!);
        const t: Transfer = {
          id, from: req.from, to: DEVICES.find((d) => d.id === req.to)?.name ?? req.to, title: tops.length > 1 ? `${tops[0]} and ${tops.length - 1} more` : tops[0]!,
          files, bytes, done: 0, state: 'waiting', by: 'panel', startedAt: Date.now(),
        };
        this.transfers = [t, ...this.transfers];
        this.push(this.snapshot());
        const step = (): void => {
          if (t.endedAt) return;
          t.state = 'sending';
          t.done = Math.min(bytes, t.done + Math.max(bytes / 12, 1));
          if (t.done >= bytes) {
            Object.assign(t, { state: 'done', endedAt: Date.now() });
            const inbox = HOMES[req.to]?.[INBOX] as Dir | undefined;
            if (inbox) inbox[req.from] = { ...(inbox[req.from] as Dir | undefined), ...Object.fromEntries(picked.map((n, i) => [tops[i]!, n])) };
          } else this.later(500, step);
          this.push(this.snapshot());
        };
        this.later(700, step);
        return { ok: true, result: { transfer: id } };
      }
      case 'cancel': {
        const t = this.transfers.find((x) => x.id === req.transfer);
        if (t && !t.endedAt) Object.assign(t, { state: 'cancelled', endedAt: Date.now() });
        this.push(this.snapshot());
        return { ok: true, result: {} };
      }
      case 'answer':
        this.requests = this.requests.filter((r) => r.id !== req.request);
        this.push(this.snapshot());
        return { ok: true, result: {} };
      case 'remove': {
        const parts = req.path.split('/');
        const name = parts.pop()!;
        const d = at(req.host, parts.join('/'));
        if (parts[0] !== INBOX || typeof d !== 'object') return fail('denied', 'only received files can be deleted here');
        delete d[name];
        return { ok: true, result: {} };
      }
      default: return fail('bad_request', 'invalid request');
    }
  }

  /** A nearby phone asks to send something. */
  incoming(): void {
    const id = `r${++this.n}`;
    this.requests = [...this.requests, {
      id, host: 'studio', device: 'Landon’s iPhone', names: ['IMG_2041.HEIC', 'IMG_2042.HEIC', 'IMG_2043.MOV'], files: 3, bytes: 212_000_000,
      expiresAt: Date.now() + 60_000,
    }];
    this.push(this.snapshot());
    this.later(60_000, () => {
      this.requests = this.requests.filter((r) => r.id !== id);
      this.push(this.snapshot());
    });
  }
}
