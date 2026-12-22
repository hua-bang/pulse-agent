import { mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { openRemoteStorage } from '@pulse-coder/storage/remote';
import { afterEach, describe, expect, it } from 'vitest';
import { startVpsDaemon, type RunningVpsDaemon } from './server.js';

function rawPost(
  url: string,
  token: string,
  body: string,
  acceptEncoding?: string,
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  raw: Buffer;
}> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = httpRequest(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          ...(acceptEncoding ? { 'Accept-Encoding': acceptEncoding } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            raw: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

describe('vps-daemon gzip JSON responses and conversations.readTail RPC', () => {
  let daemon: RunningVpsDaemon | null = null;
  let tempDir: string | null = null;

  afterEach(async () => {
    if (daemon) {
      await daemon.close();
      daemon = null;
    }
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it('gzips large JSON RPC responses when Accept-Encoding includes gzip and serves readTail', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'vps-daemon-gzip-'));
    const token = 'test-secret-token';
    daemon = await startVpsDaemon({ host: '127.0.0.1', port: 0, token, dataDir: tempDir });

    const remote = await openRemoteStorage({ endpoint: daemon.url, token });
    const bigResult = 'line-of-output-'.repeat(400);
    await remote.conversations.commit({
      scopeId: 'ws-1',
      sessionId: 'sess-1',
      expectedRevision: null,
      metadata: { title: 'Large conversation' },
      appendMessages: [
        { id: 'm-1', role: 'user', content: 'run it' },
        {
          id: 'm-2',
          role: 'assistant',
          content: 'done',
          toolCalls: [{ id: 1, name: 'bash', status: 'succeeded', result: bigResult }],
        },
      ],
    });

    const rpcBody = JSON.stringify({ method: 'conversations.read', args: ['ws-1', 'sess-1'] });
    const gzipped = await rawPost(`${daemon.url}/v1/storage/rpc`, token, rpcBody, 'gzip');
    expect(gzipped.status).toBe(200);
    expect(gzipped.headers['content-encoding']).toBe('gzip');
    expect(String(gzipped.headers.vary ?? '')).toContain('Accept-Encoding');
    const decoded = JSON.parse(gunzipSync(gzipped.raw).toString('utf8')) as {
      ok: boolean;
      result: { messages: Array<{ id: string }> };
    };
    expect(decoded.ok).toBe(true);
    expect(decoded.result.messages.map((m) => m.id)).toEqual(['m-1', 'm-2']);
    expect(gzipped.raw.byteLength).toBeLessThan(bigResult.length / 4);

    const plain = await rawPost(`${daemon.url}/v1/storage/rpc`, token, rpcBody, 'identity');
    expect(plain.status).toBe(200);
    expect(plain.headers['content-encoding']).toBeUndefined();

    const tail = await remote.conversations.readTail?.('ws-1', 'sess-1', {
      tailLimit: 1,
      compactToolsMaxChars: 80,
    });
    expect(tail).toMatchObject({
      revision: 1,
      totalMessages: 2,
      firstPosition: 1,
      hasMore: true,
    });
    const tool = (tail?.messages[0]?.toolCalls as Array<Record<string, unknown>>)[0];
    expect(String(tool.result)).toContain('truncated');

    const unchanged = await remote.conversations.readTail?.('ws-1', 'sess-1', {
      knownRevision: 1,
    });
    expect(unchanged).toMatchObject({ unchanged: true, messages: [] });

    await remote.close();
  });
});
