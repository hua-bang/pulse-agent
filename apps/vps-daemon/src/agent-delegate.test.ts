import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DelegationSessionMap } from './agent-delegate.js';
import { startVpsDaemon, type RunningVpsDaemon } from './server.js';

describe('Super Agent multi-VPS node registry and worker delegation', () => {
  const dirs: string[] = [];
  const daemons: RunningVpsDaemon[] = [];
  const servers: Array<ReturnType<typeof createServer>> = [];

  afterEach(async () => {
    for (const d of daemons.splice(0)) await d.close();
    for (const s of servers.splice(0)) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    delete process.env.PULSE_AGENT_API_KEY;
    delete process.env.PULSE_AGENT_BASE_URL;
    delete process.env.PULSE_AGENT_MODEL;
  });

  it('reuses the same worker session for follow-ups in the same global chat', () => {
    const map = new DelegationSessionMap();
    const first = map.resolve('g-1', 'local', 'ws-a');
    const second = map.resolve('g-1', 'local', 'ws-a');
    const otherWs = map.resolve('g-1', 'local', 'ws-b');
    const otherGlobal = map.resolve('g-2', 'local', 'ws-a');

    expect(first.reused).toBe(false);
    expect(second.reused).toBe(true);
    expect(second.sessionId).toBe(first.sessionId);
    expect(otherWs.sessionId).not.toBe(first.sessionId);
    expect(otherGlobal.sessionId).not.toBe(first.sessionId);
  });

  it('supports /v1/nodes CRUD and end-to-end delegate_to_workspace with session reuse and [全局派发] title', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pulse-delegate-'));
    dirs.push(root);
    const dataDir = join(root, 'data');
    const workDir = join(root, 'work');

    // Mock OpenAI chat completions server:
    // - In __global_chat__: calls delegate_to_workspace on ws-target, then summarizes.
    // - In ws-target worker: returns a concise worker summary directly.
    let globalCall = 0;
    const mockLlm = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        messages?: Array<{ role: string; content: unknown }>;
      };
      const sys = String(body.messages?.[0]?.content ?? '');
      const hasToolResult = (body.messages ?? []).some((m) => m.role === 'tool');
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });

      const emitChunk = (delta: Record<string, unknown>, finishReason: string | null = null) => {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`);
      };

      if (sys.includes('Workspace ID: __global_chat__') && !hasToolResult) {
        globalCall += 1;
        emitChunk({
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: `call_del_${globalCall}`,
              type: 'function',
              function: {
                name: 'delegate_to_workspace',
                arguments: JSON.stringify({
                  workspaceId: 'ws-target',
                  task: globalCall === 1 ? 'Run tests in ws-target' : 'Run lint in ws-target',
                  ...(globalCall === 1 ? { wait: true } : {}),
                }),
              },
            },
          ],
        });
        emitChunk({}, 'tool_calls');
      } else if (sys.includes('Workspace ID: ws-target')) {
        emitChunk({ role: 'assistant', content: 'Worker finished cleanly.' });
        emitChunk({}, 'stop');
      } else {
        emitChunk({ role: 'assistant', content: 'Router summarized worker result.' });
        emitChunk({}, 'stop');
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
    servers.push(mockLlm);
    await new Promise<void>((resolve) => mockLlm.listen(0, '127.0.0.1', resolve));
    const llmPort = (mockLlm.address() as AddressInfo).port;

    process.env.PULSE_AGENT_PROVIDER = 'openai';
    process.env.PULSE_AGENT_API_KEY = 'test-key';
    process.env.PULSE_AGENT_BASE_URL = `http://127.0.0.1:${llmPort}/v1`;
    process.env.PULSE_AGENT_MODEL = 'gpt-test';

    const daemon = await startVpsDaemon({ host: '127.0.0.1', port: 0, token: 'admin-tok', dataDir, workDir });
    daemons.push(daemon);
    const base = `http://127.0.0.1:${daemon.port}`;
    const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' };

    // 1. Test /v1/nodes CRUD
    const addRes = await fetch(`${base}/v1/nodes`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'vps-dev', name: 'Dev VPS', role: 'coding', endpoint: base, token: 'admin-tok' }),
    });
    expect(addRes.status).toBe(200);
    const listRes = await fetch(`${base}/v1/nodes?probe=1`, { headers });
    const listJson = (await listRes.json()) as { ok: boolean; nodes: Array<{ id: string; online: boolean }> };
    expect(listJson.ok).toBe(true);
    expect(listJson.nodes.find((n) => n.id === 'vps-dev')?.online).toBe(true);
    const delRes = await fetch(`${base}/v1/nodes/vps-dev`, { method: 'DELETE', headers });
    expect(delRes.status).toBe(200);

    // 2. Delegate twice from the same global session -> target workspace should have 1 reused [全局派发] session
    const firstRes = await fetch(`${base}/v1/agent/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceId: '__global_chat__', sessionId: 'global-s1', message: 'Run tests in ws-target' }),
    });
    expect(firstRes.status).toBe(200);
    expect(await firstRes.text()).toContain('Worker finished cleanly.');

    const secondRes = await fetch(`${base}/v1/agent/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceId: '__global_chat__', sessionId: 'global-s1', message: 'Now run lint in ws-target' }),
    });
    expect(secondRes.status).toBe(200);
    expect(await secondRes.text()).toContain('\\"dispatched\\":true');

    // Read ws-target conversation scope -> should contain exactly 1 worker session titled "[全局派发] ..."
    const page = await daemon.storage.conversations.list('ws-target');
    expect(page.items).toHaveLength(1);
    const title = (page.items[0].metadata as { title?: string } | undefined)?.title ?? '';
    expect(title).toContain('[全局派发]');

    // 3. Collaborator share token for ws-target can also use __global_chat__ with isolated history
    const shareCreateRes = await fetch(`${base}/v1/shares`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceId: 'ws-target', role: 'collaborator', label: 'Guest' }),
    });
    expect(shareCreateRes.status).toBe(200);
    const shareJson = (await shareCreateRes.json()) as { ok: boolean; share: { id: string; token: string } };
    expect(shareJson.ok).toBe(true);
    const shareHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${shareJson.share.token}` };

    const shareChatRes = await fetch(`${base}/v1/agent/chat`, {
      method: 'POST',
      headers: shareHeaders,
      body: JSON.stringify({ workspaceId: '__global_chat__', sessionId: 'share-global-1', message: 'Check ws-target' }),
    });
    expect(shareChatRes.status).toBe(200);
    await shareChatRes.text();

    // Share listing __global_chat__ via storage RPC sees only its own isolated session (normalized to __global_chat__), never admin's global-s1
    const shareListRes = await fetch(`${base}/v1/storage/rpc`, {
      method: 'POST',
      headers: shareHeaders,
      body: JSON.stringify({ method: 'conversations.list', args: ['__global_chat__'] }),
    });
    expect(shareListRes.status).toBe(200);
    const shareListJson = (await shareListRes.json()) as { ok: boolean; result: { items: Array<{ sessionId: string; scopeId: string }> } };
    expect(shareListJson.ok).toBe(true);
    expect(shareListJson.result.items.map((i) => i.sessionId)).toEqual(['share-global-1']);
    expect(shareListJson.result.items[0].scopeId).toBe('__global_chat__');
  });
});
