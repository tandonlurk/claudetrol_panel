// P19 and P20 in the mock: a Mac, an iPad and this browser signed in; a tunnel whose state the console can change; a
// second Mac to add.
import type {
  DeviceList, DeviceListMsg, DevicesRequest, Invite, LinkedMac, PairState, SignedInDevice, TunnelState, ViewingMac,
} from '@claudetrol/shared';

type Reply = { ok: true; result: unknown } | { ok: false; error: string };

const HOST = 'mock.invalid';
/** A real code, for https://mock.invalid/auth?code=demo, which leads nowhere. */
const QR = [
  '11111110001000100001001111111', '10000010010100001110101000001', '10111010000000110100001011101',
  '10111010011011000011001011101', '10111010000110000000001011101', '10000010110110011011001000001',
  '11111110101010101010101111111', '00000000001101000101100000000', '10010110110110111001010100000',
  '00100000011101001000011101001', '10100011001101101011111101110', '11111100100001011001011010110',
  '01010010110000111110111001011', '00000001101101100011110000000', '00010110100111100000100001111',
  '10100101101110011111000101010', '01100011100111000100110000010', '00010100001111101000011101001',
  '10011011001100101110110100011', '00000001101100110110110010011', '10010011001000001001111110100',
  '00000000110110101001100010111', '11111110011100001100101010010', '10000010111000111010100011101',
  '10111010010000010100111110001', '10111010101110001101001111110', '10111010001000000100010011101',
  '10000010001011011101100000010', '11111110101011000100101101010',
];

const PAIR_MS = 5 * 60_000;
const CODE = '482913';

export interface MockDevicesOptions {
  tunnel?: TunnelState;
  /** Only this browser is signed in. */
  alone?: boolean;
  /** A Mac is linked already: connected, or not. */
  mac?: 'online' | 'offline';
  /** Another Mac shows this one's panes. */
  viewer?: boolean;
  /** No Mac ever turns up. */
  nobody?: boolean;
}

export class MockDevices {
  private n = 3;
  private expiresIn = 10 * 60_000;
  private devices: SignedInDevice[];

  private tunnel: TunnelState;
  private macs: LinkedMac[];
  private viewers: ViewingMac[];
  private readonly nobody: boolean;
  private pair: (Omit<PairState, 'closesIn'> & { until: number }) | undefined;
  /** Counts the steps of pairing, so a timer of an earlier one does nothing. */
  private turn = 0;

  constructor(
    private readonly push: (msg: DeviceListMsg) => void, private readonly later: (ms: number, fn: () => void) => void,
    { tunnel = 'up', alone, mac, viewer, nobody }: MockDevicesOptions = {},
  ) {
    const now = Date.now();
    this.tunnel = tunnel;
    this.nobody = nobody === true;
    this.macs = !mac ? [] : [mac === 'online' ? { name: 'air', status: 'online' }
      : { name: 'air', status: 'offline', error: 'its address changed while you were apart. Put both Macs on the same network once.' }];
    this.viewers = viewer ? [{ id: 'v1', name: 'studio', online: true }] : [];
    this.devices = [
      { id: 'd1', name: 'Mac', type: 'computer', browser: 'Chrome', current: true, online: true, signedInAt: now, lastSeen: now },
      ...(alone ? [] : [
        { id: 'd2', name: 'iPad', type: 'tablet' as const, browser: 'Safari', online: true, signedInAt: now - 3 * 3_600_000, lastSeen: now },
        { id: 'd3', name: 'Access token', type: 'script' as const, online: false, signedInAt: now - 50 * 3_600_000, lastSeen: now - 49 * 3_600_000 },
      ]),
    ];
  }

  private list(): DeviceList {
    const { until, ...pair } = this.pair ?? { until: 0 };
    return {
      devices: this.devices.map((d) => ({ ...d })), tunnel: this.tunnel, ...(this.tunnel === 'up' ? { tunnelHost: HOST } : {}),
      macs: this.macs, ...(this.viewers.length ? { viewers: this.viewers } : {}),
      ...(this.pair ? { pair: { ...pair as Omit<PairState, 'closesIn'>, closesIn: Math.max(0, until - Date.now()) } } : {}),
    };
  }
  private changed(): void {
    this.push({ t: 'deviceList', ...this.list() });
  }

  handle(req: DevicesRequest): Reply {
    if (req.op === 'list') return { ok: true, result: this.list() };
    if (req.op === 'invite') {
      if (this.tunnel !== 'up') return { ok: false, error: 'the tunnel isn’t up yet' };
      return { ok: true, result: { url: `https://${HOST}/auth?code=demo`, expiresIn: this.expiresIn, qr: QR } satisfies Invite };
    }
    const error = this.change(req);
    if (error) return { ok: false, error };
    this.changed();
    return { ok: true, result: {} };
  }

  private change(req: Exclude<DevicesRequest, { op: 'list' | 'invite' }>): string | undefined {
    switch (req.op) {
      case 'signOut':
        if (!this.devices.some((d) => d.id === req.device)) return 'that device is no longer signed in';
        this.devices = this.devices.filter((d) => d.id !== req.device);
        return;
      case 'removeMac':
        if (!this.macs.some((m) => m.name === req.name)) return 'that Mac is not in this panel';
        this.macs = this.macs.filter((m) => m.name !== req.name);
        return;
      case 'removeViewer':
        this.viewers = this.viewers.filter((v) => v.id !== req.id);
        return;
      case 'pairAdd': {
        const mac = this.pair?.step === 'looking' && this.pair.found.find((f) => f.id === req.mac);
        if (!mac) return 'that Mac is no longer there';
        this.step({ step: 'connecting', role: 'adding', mac: mac.name });
        this.after(900, () => this.step({ step: 'compare', role: 'adding', mac: mac.name, code: CODE }));
        return;
      }
      case 'pair':
        if (req.act === 'confirm' && req.code !== this.pair?.code) return 'That request is over. Start again.';
        return this.act(req.act);
    }
  }

  private act(act: 'open' | 'close' | 'confirm' | 'cancel'): string | undefined {
    const p = this.pair;
    if (act === 'close') {
      this.turn++;
      this.pair = undefined;
    } else if (act === 'open') {
      if (this.tunnel !== 'up') return 'the tunnel isn’t up yet';
      if (!p || p.step === 'done' || p.step === 'failed') this.look();
    } else if (!p) return '“Add a Mac” is closed';
    else if (act === 'cancel') this.look();
    else if (p.step === 'compare') {
      this.step({ step: 'waiting', role: p.role, mac: p.mac, code: p.code });
      this.after(2000, () => this.paired());
    }
    return undefined;
  }

  private step(p: Omit<PairState, 'closesIn' | 'found'> & Partial<Pick<PairState, 'found'>>): void {
    this.turn++;
    const until = this.pair?.until ?? Date.now() + PAIR_MS;
    this.pair = { found: [], ...p, until };
    this.changed();
  }
  private after(ms: number, fn: () => void): void {
    const turn = this.turn;
    this.later(ms, () => { if (turn === this.turn) fn(); });
  }
  private look(): void {
    if (this.pair) this.pair.until = Date.now() + PAIR_MS;
    this.step({ step: 'looking' });
    if (this.nobody) return;
    this.after(2500, () => {
      const name = this.macs.some((m) => m.name === 'air') ? 'mini' : 'air';
      this.step({ step: 'looking', found: [{ id: `f-${name}`, name }] });
    });
  }
  private paired(): void {
    const { role, mac = 'Mac' } = this.pair!;
    if (role === 'added') this.viewers = [...this.viewers.filter((v) => v.name !== mac), { id: `v${++this.n}`, name: mac, online: true }];
    else {
      this.macs = [...this.macs, { name: mac, status: 'connecting' }];
      this.later(1200, () => {
        this.macs = this.macs.map((m) => (m.name === mac ? { ...m, status: 'online' } : m));
        this.changed();
      });
    }
    this.step({ step: 'done', role, mac });
  }

  /** Another Mac picked this one. */
  pairIncoming(mac = 'studio'): void {
    this.step({ step: 'compare', role: 'added', mac, code: CODE });
  }
  pairFail(error = 'the codes were not the same, so nothing was added'): void {
    this.step({ step: 'failed', role: this.pair?.role, mac: this.pair?.mac, error });
  }
  /** macOS lets nothing out to the network. */
  pairBlocked(): void {
    this.step({ step: 'looking', blocked: true });
  }

  /** Someone scanned the code. */
  join(name = 'iPhone', type: SignedInDevice['type'] = 'phone'): void {
    const now = Date.now();
    this.devices = [{ id: `d${++this.n}`, name, type, browser: 'Safari', online: true, signedInAt: now, lastSeen: now }, ...this.devices];
    this.changed();
  }
  setTunnel(state: TunnelState): void {
    this.tunnel = state;
    this.changed();
  }
  /** From the next code on. */
  setExpiry(ms: number): void {
    this.expiresIn = ms;
  }
}
