// P19 in the mock: a Mac, an iPad and this browser signed in; a tunnel whose state the console can change.
import type { DeviceList, DeviceListMsg, DevicesRequest, Invite, SignedInDevice, TunnelState } from '@claudetrol/shared';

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

export class MockDevices {
  private n = 3;
  private expiresIn = 10 * 60_000;
  private devices: SignedInDevice[];

  constructor(private readonly push: (msg: DeviceListMsg) => void, private tunnel: TunnelState, alone: boolean) {
    const now = Date.now();
    this.devices = [
      { id: 'd1', name: 'Mac', type: 'computer', browser: 'Chrome', current: true, online: true, signedInAt: now, lastSeen: now },
      ...(alone ? [] : [
        { id: 'd2', name: 'iPad', type: 'tablet' as const, browser: 'Safari', online: true, signedInAt: now - 3 * 3_600_000, lastSeen: now },
        { id: 'd3', name: 'Access token', type: 'script' as const, online: false, signedInAt: now - 50 * 3_600_000, lastSeen: now - 49 * 3_600_000 },
      ]),
    ];
  }

  private list(): DeviceList {
    return { devices: this.devices.map((d) => ({ ...d })), tunnel: this.tunnel, ...(this.tunnel === 'up' ? { tunnelHost: HOST } : {}) };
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
    if (!this.devices.some((d) => d.id === req.device)) return { ok: false, error: 'that device is no longer signed in' };
    this.devices = this.devices.filter((d) => d.id !== req.device);
    this.changed();
    return { ok: true, result: {} };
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
