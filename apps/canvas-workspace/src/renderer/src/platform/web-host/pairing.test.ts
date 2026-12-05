// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  detectClientDeviceLabel,
  exchangePairingCode,
  extractPairingInput,
  readPairingCodeFromUrl,
} from './pairing';

describe('web-host pairing', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/');
  });

  it('detects friendly device and browser labels from user agent', () => {
    expect(
      detectClientDeviceLabel(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('iPhone · Safari');
    expect(
      detectClientDeviceLabel(
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Mobile Safari/537.36',
      ),
    ).toBe('Android · Chrome');
  });

  it('reads ?pair= from URL and strips it from browser history immediately', () => {
    window.history.replaceState(null, '', '/?pair=pair_abc123456789&endpoint=https%3A%2F%2Fmac.ts.net%3A4771&keep=1');
    const parsed = readPairingCodeFromUrl();
    expect(parsed).toEqual({
      code: 'pair_abc123456789',
      endpoint: 'https://mac.ts.net:4771',
    });
    expect(window.location.search).toBe('?keep=1');
  });

  it('extracts pairing code from pasted URLs or raw codes', () => {
    expect(extractPairingInput('pair_abcdefgh1234')).toEqual({
      code: 'pair_abcdefgh1234',
      endpoint: '',
    });
    expect(extractPairingInput('https://mac.tail.ts.net:4771/?pair=pair_xyz987654321')).toEqual({
      code: 'pair_xyz987654321',
      endpoint: 'https://mac.tail.ts.net:4771',
    });
    expect(extractPairingInput('pulse-share://v1/abc')).toBeNull();
  });

  it('exchanges a pairing code for an admin token', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true, token: 'admin-token-999', role: 'admin' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const res = await exchangePairingCode({
      code: 'pair_valid123456',
      endpoint: 'https://mac.tail.ts.net:4771',
    });
    expect(res).toEqual({
      ok: true,
      creds: {
        endpoint: 'https://mac.tail.ts.net:4771',
        token: 'admin-token-999',
      },
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://mac.tail.ts.net:4771/v1/pairing/exchange',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('returns an actionable error on expired or rate-limited pairing codes', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, code: 'invalid_or_expired' }), { status: 401 }),
    );
    const expired = await exchangePairingCode({ code: 'pair_old12345678', endpoint: 'http://127.0.0.1:4770' });
    expect(expired.ok).toBe(false);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, code: 'rate_limited' }), { status: 429 }),
    );
    const limited = await exchangePairingCode({ code: 'pair_old12345678', endpoint: 'http://127.0.0.1:4770' });
    expect(limited.ok).toBe(false);
  });
});
