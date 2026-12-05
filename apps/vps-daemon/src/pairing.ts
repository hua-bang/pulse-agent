import { randomBytes } from 'node:crypto';

export const DEFAULT_PAIRING_TTL_MS = 5 * 60_000;
const CONSUMED_RETENTION_MS = 2 * 60_000;
const MAX_ACTIVE_CODES = 20;
const RATE_LIMIT_WINDOW_MS = 60_000;
const MAX_FAILURES_PER_WINDOW = 20;

interface PairingRecord {
  code: string;
  createdAt: number;
  expiresAt: number;
  consumedAt?: number;
  clientLabel?: string;
}

export interface PairingCreated {
  code: string;
  createdAt: number;
  expiresAt: number;
  ttlMs: number;
}

export interface PairingStatus {
  state: 'pending' | 'consumed' | 'expired';
  expiresAt?: number;
  consumedAt?: number;
  clientLabel?: string;
}

export type PairingExchangeResult =
  | { ok: true; consumedAt: number }
  | { ok: false; code: 'rate_limited' | 'invalid_or_expired'; message: string };

/**
 * In-memory single-use short-lived pairing code store for QR mobile onboarding.
 *
 * Codes expire after 5 minutes by default and can be exchanged exactly once.
 * Consumed entries are retained briefly (2 minutes) so the host Desktop modal
 * polling `GET /v1/pairing/status` can show an immediate "connected" receipt.
 */
export class PairingStore {
  private readonly records = new Map<string, PairingRecord>();
  private readonly failedAttempts = new Map<string, number[]>();
  private readonly now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  private prune(ts: number): void {
    for (const [code, rec] of this.records) {
      if (rec.consumedAt !== undefined) {
        if (ts - rec.consumedAt > CONSUMED_RETENTION_MS) {
          this.records.delete(code);
        }
      } else if (ts >= rec.expiresAt) {
        this.records.delete(code);
      }
    }
    for (const [ip, hits] of this.failedAttempts) {
      const fresh = hits.filter((t) => ts - t < RATE_LIMIT_WINDOW_MS);
      if (fresh.length === 0) this.failedAttempts.delete(ip);
      else this.failedAttempts.set(ip, fresh);
    }
  }

  create(options: { ttlMs?: number } = {}): PairingCreated {
    const ts = this.now();
    this.prune(ts);

    const ttlMs =
      typeof options.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs >= 10_000
        ? Math.min(Math.round(options.ttlMs), 15 * 60_000)
        : DEFAULT_PAIRING_TTL_MS;

    // Enforce bounded active code count (evict oldest pending first).
    const pending = Array.from(this.records.values())
      .filter((r) => r.consumedAt === undefined)
      .sort((a, b) => a.createdAt - b.createdAt);
    while (pending.length >= MAX_ACTIVE_CODES) {
      const oldest = pending.shift();
      if (oldest) this.records.delete(oldest.code);
    }

    const code = `pair_${randomBytes(12).toString('base64url')}`;
    const record: PairingRecord = {
      code,
      createdAt: ts,
      expiresAt: ts + ttlMs,
    };
    this.records.set(code, record);
    return {
      code,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      ttlMs,
    };
  }

  getStatus(rawCode: string): PairingStatus {
    const ts = this.now();
    this.prune(ts);
    const code = rawCode.trim();
    if (!code) return { state: 'expired' };
    const rec = this.records.get(code);
    if (!rec) return { state: 'expired' };
    if (rec.consumedAt !== undefined) {
      return {
        state: 'consumed',
        expiresAt: rec.expiresAt,
        consumedAt: rec.consumedAt,
        ...(rec.clientLabel ? { clientLabel: rec.clientLabel } : {}),
      };
    }
    if (ts >= rec.expiresAt) {
      this.records.delete(code);
      return { state: 'expired' };
    }
    return { state: 'pending', expiresAt: rec.expiresAt };
  }

  exchange(rawCode: string, remoteIp: string, clientLabel?: string): PairingExchangeResult {
    const ts = this.now();
    this.prune(ts);
    const ipKey = remoteIp || 'unknown';
    const recentFailures = this.failedAttempts.get(ipKey) ?? [];
    if (recentFailures.length >= MAX_FAILURES_PER_WINDOW) {
      return {
        ok: false,
        code: 'rate_limited',
        message: 'Too many failed pairing attempts. Try again in a minute.',
      };
    }

    const code = rawCode.trim();
    const rec = code ? this.records.get(code) : undefined;
    if (!rec || rec.consumedAt !== undefined || ts >= rec.expiresAt) {
      recentFailures.push(ts);
      this.failedAttempts.set(ipKey, recentFailures);
      if (rec && rec.consumedAt === undefined && ts >= rec.expiresAt) {
        this.records.delete(code);
      }
      return {
        ok: false,
        code: 'invalid_or_expired',
        message: 'Pairing code is invalid, expired, or already used.',
      };
    }

    rec.consumedAt = ts;
    const trimmedLabel = clientLabel?.trim().slice(0, 80);
    if (trimmedLabel) rec.clientLabel = trimmedLabel;
    return { ok: true, consumedAt: ts };
  }
}
