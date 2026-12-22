import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isAbsolute, relative, resolve } from 'node:path';
import { gzip, gzipSync } from 'node:zlib';

export function isPathWithin(baseDir: string, candidatePath: string): boolean {
  const rel = relative(resolve(baseDir), resolve(candidatePath));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function verifyBearerToken(req: IncomingMessage, expectedToken: string): boolean {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const provided = header.slice('Bearer '.length).trim();
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

const REMOTE_URI_PREFIX = 'pulse-remote://';

/**
 * Resolve a `pulse-remote://<rel>` URI strictly inside `rootDir`.
 * Rejects path traversal (`..`), absolute escapes, backslashes, or non-matching prefixes.
 */
export function resolveRemoteFilePath(rootDir: string, uri: string): string | null {
  if (!uri.startsWith(REMOTE_URI_PREFIX)) return null;
  const raw = uri.slice(REMOTE_URI_PREFIX.length).replace(/^\/+/, '');
  if (!raw || raw.includes('\0') || raw.includes('\\')) return null;
  const root = resolve(rootDir);
  const full = resolve(root, raw);
  const rel = relative(root, full);
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || rel.includes('../') || rel.includes('..\\')) {
    return null;
  }
  return full;
}

export async function readJsonBody<T = unknown>(
  req: IncomingMessage,
  maxBytes = 16 * 1024 * 1024,
): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    total += buf.length;
    if (total > maxBytes) {
      throw new Error(`Request body exceeded ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {} as T;
  return JSON.parse(text) as T;
}

const JSON_GZIP_MIN_BYTES = 1024;
const JSON_GZIP_ASYNC_THRESHOLD_BYTES = 64 * 1024;

function appendVaryAcceptEncoding(res: ServerResponse): void {
  const existing = res.getHeader('Vary');
  if (!existing) {
    res.setHeader('Vary', 'Accept-Encoding');
    return;
  }
  const str = Array.isArray(existing) ? existing.join(', ') : String(existing);
  if (!/\baccept-encoding\b/i.test(str)) {
    res.setHeader('Vary', `${str}, Accept-Encoding`);
  }
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const raw = Buffer.from(JSON.stringify(body), 'utf8');
  const acceptEncoding = String(res.req?.headers?.['accept-encoding'] ?? '');
  const useGzip = raw.byteLength >= JSON_GZIP_MIN_BYTES && /\bgzip\b/i.test(acceptEncoding);
  const baseHeaders: Record<string, string | number> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  };

  if (!useGzip) {
    res.writeHead(status, { ...baseHeaders, 'Content-Length': raw.byteLength });
    res.end(raw);
    return;
  }

  const sendCompressed = (compressed: Buffer) => {
    if (res.destroyed || res.writableEnded) return;
    appendVaryAcceptEncoding(res);
    res.writeHead(status, {
      ...baseHeaders,
      'Content-Encoding': 'gzip',
      'Content-Length': compressed.byteLength,
    });
    res.end(compressed);
  };

  if (raw.byteLength < JSON_GZIP_ASYNC_THRESHOLD_BYTES) {
    sendCompressed(gzipSync(raw, { level: 6 }));
    return;
  }

  gzip(raw, { level: 6 }, (err, compressed) => {
    if (res.destroyed || res.writableEnded) return;
    if (err || !compressed) {
      res.writeHead(status, { ...baseHeaders, 'Content-Length': raw.byteLength });
      res.end(raw);
      return;
    }
    sendCompressed(compressed);
  });
}

/** Pending bytes after which an SSE reader counts as stalled. */
export const MAX_PENDING_SSE_BYTES = 1024 * 1024;

/**
 * Write one SSE frame. A stalled reader would make Node buffer without limit,
 * so it is destroyed instead; clients reconnect and resync. Returns false when
 * the subscriber must be removed.
 */
export function writeSseFrame(res: ServerResponse, frame: string): boolean {
  if (res.destroyed || res.writableLength > MAX_PENDING_SSE_BYTES) {
    res.destroy();
    return false;
  }
  try {
    res.write(frame);
    return true;
  } catch {
    return false;
  }
}
