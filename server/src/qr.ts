// QR codes as squares, for the app to draw (P19). The encoder is the one inside qrcode-terminal, which index.ts
// already uses for the terminal; its main module only draws text.
import { createRequire } from 'node:module';

interface Encoder { addData(text: string): void; make(): void; getModuleCount(): number; isDark(row: number, col: number): boolean }
const require = createRequire(import.meta.url);
const QRCode = require('qrcode-terminal/vendor/QRCode') as new (type: number, level: number) => Encoder;
const LEVEL = require('qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel') as { L: number; M: number };

/** One string per row, '1' for a dark square. No quiet zone. */
export function qrSquares(text: string): string[] {
  const code = new QRCode(-1, LEVEL.M); // -1: the smallest that fits
  code.addData(text);
  code.make();
  const n = code.getModuleCount();
  return Array.from({ length: n }, (_, row) => Array.from({ length: n }, (__, col) => (code.isDark(row, col) ? '1' : '0')).join(''));
}
