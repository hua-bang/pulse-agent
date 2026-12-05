import { describe, expect, it } from 'vitest';
import { buildQrSvgPath, encodeQrMatrix } from './qrEncode';

describe('ISO/IEC 18004 QR code encoder', () => {
  it('encodes short and long pairing URLs with valid finder, timing, and dark-module geometry', () => {
    const shortUrl = 'http://192.168.1.42:4770/?pair=pair_1234567890abcdef';
    const shortQr = encodeQrMatrix(shortUrl);
    expect(shortQr.version).toBe(4);
    expect(shortQr.size).toBe(33);

    const longUrl = 'https://jaspers-macbook-pro.tail12345.ts.net:4771/?pair=pair_abcdef1234567890';
    const longQr = encodeQrMatrix(longUrl);
    expect(longQr.version).toBeGreaterThanOrEqual(5);
    expect(longQr.size).toBe(17 + longQr.version * 4);

    for (const qr of [shortQr, longQr]) {
      const at = (r: number, c: number) => qr.modules[r * qr.size + c];
      // Top-left 7x7 finder outer ring and 3x3 center.
      for (let i = 0; i < 7; i += 1) {
        expect(at(0, i)).toBe(1);
        expect(at(6, i)).toBe(1);
        expect(at(i, 0)).toBe(1);
        expect(at(i, 6)).toBe(1);
      }
      expect(at(3, 3)).toBe(1);
      expect(at(1, 1)).toBe(0);
      // Top-right and bottom-left finder centers.
      expect(at(3, qr.size - 4)).toBe(1);
      expect(at(qr.size - 4, 3)).toBe(1);
      // Dark module at (size - 8, 8).
      expect(at(qr.size - 8, 8)).toBe(1);
      // Timing pattern alternates on row 6 and col 6.
      expect(at(6, 8)).toBe(1);
      expect(at(6, 9)).toBe(0);
      expect(at(8, 6)).toBe(1);
      expect(at(9, 6)).toBe(0);
    }
  });

  it('produces a valid SVG path with 4-module quiet zone', () => {
    const qr = encodeQrMatrix('https://mac.ts.net:4771/?pair=pair_abc123456789');
    const svg = buildQrSvgPath(qr, 4);
    expect(svg.viewBox).toBe(`0 0 ${qr.size + 8} ${qr.size + 8}`);
    expect(svg.path).toMatch(/^M\d+,\d+h\d+v1h-\d+z/);
  });

  it('handles Version 7+ (version info blocks) and rejects oversized payloads cleanly', () => {
    const v7Url = `https://very-long-hostname.tail123456.ts.net:4771/?pair=${'a'.repeat(80)}`;
    const qr = encodeQrMatrix(v7Url);
    expect(qr.version).toBeGreaterThanOrEqual(7);
    expect(() => encodeQrMatrix('x'.repeat(250))).toThrow(/too long/i);
  });
});
