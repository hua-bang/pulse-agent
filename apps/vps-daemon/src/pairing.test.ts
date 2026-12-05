import { describe, expect, it } from 'vitest';
import { PairingStore } from './pairing.js';

describe('PairingStore', () => {
  it('issues single-use 5-minute pairing codes and reports consumed receipt', () => {
    let clock = 1_000_000;
    const store = new PairingStore(() => clock);

    const created = store.create();
    expect(created.code.startsWith('pair_')).toBe(true);
    expect(store.getStatus(created.code)).toEqual({
      state: 'pending',
      expiresAt: created.expiresAt,
    });

    const first = store.exchange(created.code, '10.0.0.2', 'iPhone Safari');
    expect(first.ok).toBe(true);
    expect(store.getStatus(created.code)).toMatchObject({
      state: 'consumed',
      clientLabel: 'iPhone Safari',
    });

    // Second exchange with the same code must fail.
    const replay = store.exchange(created.code, '10.0.0.2');
    expect(replay).toMatchObject({ ok: false, code: 'invalid_or_expired' });

    // After 5 minutes, unconsumed codes expire.
    const expiring = store.create({ ttlMs: 30_000 });
    clock += 31_000;
    expect(store.getStatus(expiring.code)).toEqual({ state: 'expired' });
    expect(store.exchange(expiring.code, '10.0.0.2')).toMatchObject({
      ok: false,
      code: 'invalid_or_expired',
    });
  });

  it('rate limits repeated invalid guesses per remote IP', () => {
    const store = new PairingStore(() => 10_000);
    for (let i = 0; i < 20; i++) {
      expect(store.exchange(`pair_bad_${i}`, '192.168.1.9')).toMatchObject({
        ok: false,
        code: 'invalid_or_expired',
      });
    }
    expect(store.exchange('pair_bad_21', '192.168.1.9')).toMatchObject({
      ok: false,
      code: 'rate_limited',
    });
  });
});
