import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EntityRecord } from '@pulse-coder/storage';
import { createCanvasCompatibilityStore } from '@pulse-coder/storage/canvas';
import { WorkspaceDirRegistry } from './agent-workdir.js';
import { extractStoredMessages, replaceConversationMessages } from './agent-conversation-store.js';
import { startVpsDaemon, type RunningVpsDaemon } from './server.js';

describe('vps-daemon lightweight agent loop', () => {
  const cleanups: Array<() => Promise<void>> = [];

  const originalHome = process.env.HOME;

  afterEach(async () => {
    vi.restoreAllMocks();
    process.env.HOME = originalHome;
    delete process.env.PULSE_AGENT_API_KEY;
    delete process.env.PULSE_AGENT_BASE_URL;
    delete process.env.PULSE_AGENT_MODEL;
    delete process.env.PULSE_AGENT_PROVIDER;
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('discovers .pulse-coder/skills, executes canvas + bash + load_skill tools, streams SSE, and persists conversation', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'vps-agent-test-'));
    cleanups.push(() => rm(tempRoot, { recursive: true, force: true }));
    const dataDir = join(tempRoot, 'data');
    const workDir = join(tempRoot, 'work');
    // Skill discovery also reads ~/.pulse-coder/skills; keep the developer's out.
    process.env.HOME = join(tempRoot, 'home');
    const skillDir = join(workDir, '.pulse-coder', 'skills', 'canvas-summary');
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, 'SKILL.md'),
      '---\nname: canvas-summary\ndescription: Summarize canvas cards concisely\n---\nAlways create a Summary node on the canvas.\n',
      'utf8',
    );

    const preview = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4AAAAABJRU5ErkJggg==',
      'base64',
    );
    const previewPath = join(workDir, 'preview.png');
    await writeFile(previewPath, preview);

    // Local mock OpenAI-compatible SSE server:
    // Step 1 -> emits tool calls for skills, canvas, shell, and image reply
    // Step 2 -> emits final assistant text
    let llmCallCount = 0;
    const llmBodies: string[] = [];
    const mockLlm = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      llmCallCount += 1;
      llmBodies.push(Buffer.concat(chunks).toString('utf8'));

      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      const baseChunk = {
        id: `chatcmpl-${llmCallCount}`,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'mock-model',
      };
      if (llmCallCount === 1) {
        const calls = [
          {
            index: 0,
            id: 'call_skill',
            type: 'function',
            function: { name: 'load_skill', arguments: JSON.stringify({ name: 'canvas-summary' }) },
          },
          {
            index: 1,
            id: 'call_canvas',
            type: 'function',
            function: {
              name: 'canvas_create_node',
              arguments: JSON.stringify({ title: 'Summary', content: 'Created by VPS Agent' }),
            },
          },
          {
            index: 2,
            id: 'call_bash',
            type: 'function',
            function: { name: 'bash', arguments: JSON.stringify({ command: 'echo hello-vps' }) },
          },
          {
            index: 3,
            id: 'call_image',
            type: 'function',
            function: {
              name: 'reply_with_image',
              arguments: JSON.stringify({ filePath: previewPath, title: 'H5 preview' }),
            },
          },
        ];
        res.write(
          `data: ${JSON.stringify({ ...baseChunk, choices: [{ index: 0, delta: { role: 'assistant', content: 'Checking.' }, finish_reason: null }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ ...baseChunk, choices: [{ index: 0, delta: { tool_calls: calls }, finish_reason: null }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ ...baseChunk, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      res.write(
        `data: ${JSON.stringify({ ...baseChunk, choices: [{ index: 0, delta: { role: 'assistant', content: 'All done! ' }, finish_reason: null }] })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ ...baseChunk, choices: [{ index: 0, delta: { content: 'Created the Summary node.' }, finish_reason: null }] })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ ...baseChunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });

    await new Promise<void>((resolve) => mockLlm.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => mockLlm.close(() => resolve())));
    const llmAddr = mockLlm.address();
    const llmPort = typeof llmAddr === 'object' && llmAddr ? llmAddr.port : 0;

    process.env.PULSE_AGENT_PROVIDER = 'openai';
    process.env.PULSE_AGENT_API_KEY = 'test-key';
    process.env.PULSE_AGENT_BASE_URL = `http://127.0.0.1:${llmPort}/v1`;
    process.env.PULSE_AGENT_MODEL = 'mock-model';

    const daemon: RunningVpsDaemon = await startVpsDaemon({
      host: '127.0.0.1',
      port: 0,
      token: 'admin-token',
      dataDir,
      workDir,
    });
    cleanups.push(() => daemon.close());

    const authHeaders = {
      Authorization: 'Bearer admin-token',
      'Content-Type': 'application/json',
    };

    const statusRes = await fetch(`${daemon.url}/v1/agent/status`, { headers: authHeaders });
    const statusBody = (await statusRes.json()) as { ok: boolean; configured: boolean; skillsCount: number };
    expect(statusBody).toMatchObject({ ok: true, configured: true, skillsCount: 1 });

    const skillsRes = await fetch(`${daemon.url}/v1/agent/skills`, { headers: authHeaders });
    const skillsBody = (await skillsRes.json()) as { ok: boolean; skills: Array<{ name: string }> };
    expect(skillsBody.skills.map((s) => s.name)).toEqual(['canvas-summary']);

    const chatRes = await fetch(`${daemon.url}/v1/agent/chat`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        workspaceId: 'ws-agent',
        sessionId: 'sess-1',
        runId: 'run-1',
        message: 'Summarize canvas and check environment',
      }),
    });
    expect(chatRes.status).toBe(200);
    const sseText = await chatRes.text();
    expect(sseText).toContain('event: tool_call');
    expect(sseText).toContain('"name":"load_skill"');
    expect(sseText).toContain('"name":"canvas_create_node"');
    expect(sseText).toContain('"name":"bash"');
    expect(sseText).toContain('hello-vps');
    expect(sseText).toContain('event: text_delta');
    expect(sseText).toContain('Created the Summary node.');
    expect(sseText).toContain('event: complete');
    // The model's follow-up call must carry its own tool calls and results;
    // otherwise it never sees them and repeats the same calls.
    expect(llmCallCount).toBe(2);
    const followUp = JSON.parse(llmBodies[1]) as { messages: Array<{ role: string; tool_call_id?: string; content?: unknown }> };
    expect(followUp.messages.some((m) => m.role === 'assistant')).toBe(true);
    const toolMessages = followUp.messages.filter((m) => m.role === 'tool');
    expect(toolMessages.map((m) => m.tool_call_id).sort()).toEqual(['call_bash', 'call_canvas', 'call_image', 'call_skill']);
    expect(JSON.stringify(toolMessages)).toContain('hello-vps');

    const previewUri = /pulse-remote:\/\/\/ws-agent\/chat-images\/[a-f0-9-]+\.png/.exec(sseText)?.[0];
    expect(previewUri).toBeDefined();
    const query = new URLSearchParams({ uri: previewUri!, raw: '1' });
    const previewUrl = `${daemon.url}/v1/files?${query}`;
    expect((await fetch(previewUrl)).status).toBe(401);
    query.set('token', 'admin-token');
    const previewRes = await fetch(`${daemon.url}/v1/files?${query}`);
    expect(previewRes.status).toBe(200);
    expect(previewRes.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await previewRes.arrayBuffer())).toEqual(preview);

    // A finished run stays resumable: a client that lost its stream replays the tail.
    const resumeRes = await fetch(`${daemon.url}/v1/agent/runs/run-1/events?after=0`, { headers: authHeaders });
    const resumeText = await resumeRes.text();
    expect(resumeText).toContain('Created the Summary node.');
    expect(resumeText).toContain('event: complete');
    const runsRes = await fetch(`${daemon.url}/v1/agent/runs?workspaceId=ws-agent&sessionId=sess-1`, { headers: authHeaders });
    expect(await runsRes.json()).toMatchObject({ ok: true, active: null, queued: [] });

    // Verify canvas mutation persisted in SQLite storage.
    const canvasStore = createCanvasCompatibilityStore(daemon.storage.canvas);
    const canvas = await canvasStore.readCanvas('ws-agent');
    expect(canvas?.nodes).toHaveLength(1);
    expect(canvas?.nodes?.[0]).toMatchObject({ title: 'Summary', content: 'Created by VPS Agent' });

    // Verify conversation persisted in SQLite storage with Electron-compatible metadata.session header.
    const conv = await daemon.storage.conversations.read('ws-agent', 'sess-1');
    expect(conv?.messages).toHaveLength(2);
    expect(JSON.stringify(conv?.messages)).toContain(previewUri);
    const reply = extractStoredMessages(conv)[1];
    expect(reply.contentBlocks).toEqual([
      { type: 'text', text: 'Checking.' },
      ...['call_skill', 'call_canvas', 'call_bash', 'call_image'].map((toolCallId, index) => ({
        type: 'tool', toolId: index + 1, toolCallId,
      })),
      { type: 'text', text: 'All done! Created the Summary node.' },
    ]);
    expect(reply.content).toBe('Checking.All done! Created the Summary node.');
    expect(conv?.messages?.map((m) => (m as unknown as { data?: { role?: string }; role?: string }).data?.role ?? (m as unknown as { role?: string }).role)).toEqual(['user', 'assistant']);
    expect(conv?.metadata?.session).toMatchObject({
      sessionId: 'sess-1',
      workspaceId: 'ws-agent',
    });
    expect(typeof (conv?.metadata?.session as { startedAt?: unknown })?.startedAt).toBe('string');

    // Verify viewer share token is blocked from POST /v1/agent/chat.
    const shareRes = await fetch(`${daemon.url}/v1/shares`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ workspaceId: 'ws-agent', role: 'viewer', label: 'ReadOnly' }),
    });
    const shareBody = (await shareRes.json()) as { share: { token: string } };
    const viewerChat = await fetch(`${daemon.url}/v1/agent/chat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${shareBody.share.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-agent', message: 'hi' }),
    });
    expect(viewerChat.status).toBe(403);
  });

  it('rejects stale edits before and after submission and preserves retained message identities', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'vps-agent-edit-'));
    cleanups.push(() => rm(tempRoot, { recursive: true, force: true }));
    process.env.HOME = join(tempRoot, 'home');
    process.env.PULSE_AGENT_API_KEY = 'test-key';
    process.env.PULSE_AGENT_BASE_URL = 'http://127.0.0.1:1/v1';
    process.env.PULSE_AGENT_MODEL = 'mock-model';
    const daemon = await startVpsDaemon({
      host: '127.0.0.1',
      port: 0,
      token: 'admin-token',
      dataDir: join(tempRoot, 'data'),
      workDir: tempRoot,
    });
    cleanups.push(() => daemon.close());
    const scopeId = 'ws-edit';
    const sessionId = 'session';
    const repository = daemon.storage.conversations;
    const messages: EntityRecord[] = [
      { id: 'old', role: 'user', content: 'First', extra: 'preserve' },
      { id: 'reply', role: 'assistant', content: 'Answer', runId: 'first' },
      { id: 'edit', role: 'user', content: 'Edit me' },
      { id: 'last', role: 'assistant', content: 'Last', runId: 'second' },
    ];
    await repository.commit({ scopeId, sessionId, expectedRevision: null, appendMessages: messages });
    const base = (await repository.read(scopeId, sessionId))!;
    const post = (fields: Record<string, unknown>) => fetch(`${daemon.url}/v1/agent/chat`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: scopeId, sessionId, message: 'Edited', truncateAt: 2, ...fields }),
    });
    for (const fields of [
      { expectedRevision: base.revision + 1 },
      { editBase: { messageCount: 2 } },
      { editBase: { messageCount: 4, lastRunId: 'wrong' } },
      { truncateAt: 1 },
      { truncateAt: 4 },
    ]) {
      const response = await post(fields);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'CHAT_RECOVERY_REJECTED' });
    }
    vi.spyOn(repository, 'read').mockRejectedValueOnce(new Error('read failed'));
    expect((await post({})).status).toBe(503);
    const append = { id: 'new', role: 'user', content: 'Other device' };
    // A retry can reach submit while the original request still resolves the workspace.
    const request = { runId: 'retry-edit', editBase: { messageCount: 4, lastRunId: 'second' } };
    let replay = '';
    vi.spyOn(WorkspaceDirRegistry.prototype, 'resolve').mockImplementationOnce(async () => {
      replay = await (await post(request)).text();
      return tempRoot;
    }).mockImplementationOnce(async () => {
      await repository.commit({ scopeId, sessionId, expectedRevision: base.revision, appendMessages: [append] });
      return tempRoot;
    });
    const response = await post(request);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(replay);
    expect(replay).toContain('"code":"CHAT_RECOVERY_REJECTED"');
    const current = (await repository.read(scopeId, sessionId))!;
    expect(current.messages).toEqual([...messages, append]);

    vi.spyOn(WorkspaceDirRegistry.prototype, 'resolve').mockImplementationOnce(async () => {
      const claim = await fetch(`${daemon.url}/v1/chat-room/claim`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceId: scopeId, conversationId: sessionId, clientId: 'other' }),
      });
      expect(await claim.json()).toMatchObject({ claimed: true });
      return tempRoot;
    });
    const blocked = await post({ runId: 'queued-edit' });
    expect(blocked.status).toBe(200);
    const cancel = await fetch(`${daemon.url}/v1/agent/abort`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: scopeId, sessionId, runId: 'queued-edit' }),
    });
    expect(await cancel.json()).toMatchObject({ aborted: true });
    expect(await blocked.text()).toContain('"stopped":true');
    expect(await repository.read(scopeId, sessionId)).toEqual(current);

    const edit = { revision: current.revision, generation: current.generation, truncateAt: 2 };
    const replacement = { role: 'user' as const, content: 'Edited', timestamp: Date.now() };
    const replace = () => replaceConversationMessages(daemon.storage, scopeId, sessionId, edit, replacement, 'Title');
    const commit = vi.spyOn(repository, 'commit').mockRejectedValueOnce(Object.assign(new Error('stale'), { code: 'revision_conflict' }));
    await expect(replace()).rejects.toThrow('stale');
    expect(commit).toHaveBeenCalledTimes(1);
    await replace();
    const updated = await repository.read(scopeId, sessionId);
    expect(updated?.messages).toEqual([...messages.slice(0, 2), expect.objectContaining(replacement)]);
  });

  it('injects <turn_context> for selected nodes, supports truncateAt edit/regenerate, and lists workspace running sessions', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'vps-agent-ctx-test-'));
    cleanups.push(() => rm(tempRoot, { recursive: true, force: true }));
    const dataDir = join(tempRoot, 'data');
    const workDir = join(tempRoot, 'work');
    process.env.HOME = join(tempRoot, 'home');
    await mkdir(workDir, { recursive: true });

    const llmBodies: Array<{ messages: Array<{ role: string; content: string }> }> = [];
    const mockLlm = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        messages: Array<{ role: string; content: string }>;
      };
      llmBodies.push(parsed);
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      const baseChunk = {
        id: `chatcmpl-${llmBodies.length}`,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'mock-model',
      };
      res.write(
        `data: ${JSON.stringify({ ...baseChunk, choices: [{ index: 0, delta: { role: 'assistant', content: `reply-${llmBodies.length}` }, finish_reason: null }] })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ ...baseChunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });

    await new Promise<void>((resolve) => mockLlm.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => mockLlm.close(() => resolve())));
    const llmAddr = mockLlm.address();
    const llmPort = typeof llmAddr === 'object' && llmAddr ? llmAddr.port : 0;

    process.env.PULSE_AGENT_PROVIDER = 'openai';
    process.env.PULSE_AGENT_API_KEY = 'test-key';
    process.env.PULSE_AGENT_BASE_URL = `http://127.0.0.1:${llmPort}/v1`;
    process.env.PULSE_AGENT_MODEL = 'mock-model';

    const daemon: RunningVpsDaemon = await startVpsDaemon({
      host: '127.0.0.1',
      port: 0,
      token: 'admin-token',
      dataDir,
      workDir,
    });
    cleanups.push(() => daemon.close());

    const authHeaders = {
      Authorization: 'Bearer admin-token',
      'Content-Type': 'application/json',
    };

    // Turn 1: with selectedNodes + mentionedWorkspaceIds + contextSnapshot
    const turn1 = await fetch(`${daemon.url}/v1/agent/chat`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        workspaceId: 'ws-ctx',
        sessionId: 'sess-ctx',
        runId: 'run-ctx-1',
        message: 'Summarize this card',
        mentionedWorkspaceIds: ['ws-other'],
        requestContext: {
          selectedNodes: [{ id: 'node-42', title: 'Architecture Notes', type: 'text' }],
          contextSnapshot: { scopeLabel: 'ws-ctx', executionMode: 'auto', modelLabel: 'mock', capturedAt: 123 },
        },
      }),
    });
    expect(turn1.status).toBe(200);
    await turn1.text();

    // Model saw <turn_context> with selected node and mentioned workspace.
    const firstUserMsg = llmBodies[0].messages.find((m) => m.role === 'user');
    expect(firstUserMsg?.content).toContain('<turn_context>');
    expect(firstUserMsg?.content).toContain('[node-42] (text) Architecture Notes');
    expect(firstUserMsg?.content).toContain('`ws-other`');
    expect(firstUserMsg?.content).toContain('Summarize this card');

    // Stored history keeps clean user text and contextSnapshot.
    const convAfter1 = await daemon.storage.conversations.read('ws-ctx', 'sess-ctx');
    expect(convAfter1?.messages).toHaveLength(2);
    const storedUser1 = convAfter1?.messages[0] as unknown as { content?: string; contextSnapshot?: { scopeLabel?: string } };
    expect(storedUser1.content).toBe('Summarize this card');
    expect(storedUser1.contextSnapshot?.scopeLabel).toBe('ws-ctx');

    // Turn 2: edit/regenerate from index 0 via truncateAt=0
    const turn2 = await fetch(`${daemon.url}/v1/agent/chat`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        workspaceId: 'ws-ctx',
        sessionId: 'sess-ctx',
        runId: 'run-ctx-2',
        message: 'Edited first question',
        truncateAt: 0,
      }),
    });
    expect(turn2.status).toBe(200);
    await turn2.text();

    // Model only received the edited user message (prior turn was truncated),
    // with per-turn canvas summary in <turn_context> so systemPrompt stays cache-stable.
    const turn2Users = llmBodies[1].messages.filter((m) => m.role === 'user');
    expect(turn2Users).toHaveLength(1);
    expect(String(turn2Users[0].content)).toContain('Edited first question');
    expect(String(turn2Users[0].content)).not.toContain('Summarize this');
    expect(llmBodies[1].messages[0].content).toBe(llmBodies[0].messages[0].content);

    const convAfter2 = await daemon.storage.conversations.read('ws-ctx', 'sess-ctx');
    expect(convAfter2?.messages).toHaveLength(2);
    expect((convAfter2?.messages[0] as unknown as { content?: string }).content).toBe('Edited first question');
    expect((convAfter2?.messages[1] as unknown as { content?: string }).content).toBe('reply-2');

    // A Desktop lease blocks a full daemon request, including detached JSON retries.
    const room = { workspaceId: 'ws-ctx', conversationId: 'sess-ctx', clientId: 'desktop' };
    const roomPost = async (action: string) => (await fetch(`${daemon.url}/v1/chat-room/${action}`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify(room),
    })).json();
    expect(await roomPost('claim')).toMatchObject({ claimed: true });
    const queued = {
      workspaceId: 'ws-ctx',
      sessionId: 'sess-ctx',
      runId: 'queued-full',
      message: '',
      attachments: [{ id: 'file', path: 'fixture.txt' }],
      requestContext: { contextSnapshot: { scopeLabel: 'saved' } },
    };
    for (let i = 0; i < 2; i++) {
      const accepted = await fetch(`${daemon.url}/v1/agent/chat`, {
        method: 'POST',
        headers: { ...authHeaders, Accept: 'application/json' },
        body: JSON.stringify(queued),
      });
      expect(await accepted.json()).toEqual({ ok: true, runId: queued.runId });
    }
    const state = await fetch(`${daemon.url}/v1/agent/runs?workspaceId=ws-ctx&sessionId=sess-ctx`, { headers: authHeaders });
    expect(await state.json()).toMatchObject({ active: null, queued: [{ runId: queued.runId }] });
    expect(llmBodies).toHaveLength(2);
    expect(await roomPost('release')).toMatchObject({ ok: true });
    const stream = await fetch(`${daemon.url}/v1/agent/runs/${queued.runId}/events`, { headers: authHeaders });
    expect(await stream.text()).toContain('event: complete');
    expect(llmBodies).toHaveLength(3);
    const history = await daemon.storage.conversations.read('ws-ctx', 'sess-ctx');
    expect(history?.messages[2]).toMatchObject({
      content: queued.message,
      attachments: queued.attachments,
      contextSnapshot: queued.requestContext.contextSnapshot,
    });

    // Workspace-level running sessions endpoint works without sessionId.
    const runningRes = await fetch(`${daemon.url}/v1/agent/runs?workspaceId=ws-ctx`, { headers: authHeaders });
    expect(runningRes.status).toBe(200);
    expect(await runningRes.json()).toEqual({
      ok: true,
      workspaceId: 'ws-ctx',
      conversationSessionIds: [],
    });
  });

  it('supports raw image serving, chat image attachments, clarify round-trip, and expanded canvas tools', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'vps-agent-media-test-'));
    cleanups.push(() => rm(tempRoot, { recursive: true, force: true }));
    const dataDir = join(tempRoot, 'data');
    const workDir = join(tempRoot, 'work');
    process.env.HOME = join(tempRoot, 'home');
    await mkdir(workDir, { recursive: true });

    let llmStep = 0;
    const llmBodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    const mockLlm = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      llmStep += 1;
      llmBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      const baseChunk = {
        id: `chatcmpl-media-${llmStep}`,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'mock-model',
      };
      if (llmStep === 1) {
        const calls = [
          {
            index: 0,
            id: 'call_mm',
            type: 'function',
            function: {
              name: 'canvas_create_node',
              arguments: JSON.stringify({
                type: 'mindmap',
                title: 'Launch Plan',
                children: ['Design', 'Ship'],
              }),
            },
          },
          {
            index: 1,
            id: 'call_clarify',
            type: 'function',
            function: {
              name: 'clarify',
              arguments: JSON.stringify({
                question: 'Proceed with grid layout?',
                kind: 'approval',
              }),
            },
          },
        ];
        res.write(
          `data: ${JSON.stringify({ ...baseChunk, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: calls }, finish_reason: null }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ ...baseChunk, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      if (llmStep === 2) {
        const calls = [
          {
            index: 0,
            id: 'call_arrange',
            type: 'function',
            function: {
              name: 'canvas_arrange_nodes',
              arguments: JSON.stringify({ layout: 'grid', gap: 32 }),
            },
          },
        ];
        res.write(
          `data: ${JSON.stringify({ ...baseChunk, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: calls }, finish_reason: null }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ ...baseChunk, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.write(
        `data: ${JSON.stringify({ ...baseChunk, choices: [{ index: 0, delta: { role: 'assistant', content: 'Mindmap arranged!' }, finish_reason: null }] })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ ...baseChunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });

    await new Promise<void>((resolve) => mockLlm.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => mockLlm.close(() => resolve())));
    const llmAddr = mockLlm.address();
    const llmPort = typeof llmAddr === 'object' && llmAddr ? llmAddr.port : 0;

    process.env.PULSE_AGENT_PROVIDER = 'openai';
    process.env.PULSE_AGENT_API_KEY = 'test-key';
    process.env.PULSE_AGENT_BASE_URL = `http://127.0.0.1:${llmPort}/v1`;
    process.env.PULSE_AGENT_MODEL = 'mock-model';

    const daemon: RunningVpsDaemon = await startVpsDaemon({
      host: '127.0.0.1',
      port: 0,
      token: 'admin-token',
      dataDir,
      workDir,
    });
    cleanups.push(() => daemon.close());

    const authHeaders = {
      Authorization: 'Bearer admin-token',
      'Content-Type': 'application/json',
    };

    // 1. Upload an image via PUT /v1/files and fetch raw binary via GET /v1/files?raw=1&token=...
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const imageUri = 'pulse-remote:///ws-media/assets/shot.png';
    const putRes = await fetch(`${daemon.url}/v1/files?uri=${encodeURIComponent(imageUri)}`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ base64: pngBytes.toString('base64') }),
    });
    expect(putRes.status).toBe(200);

    const rawRes = await fetch(`${daemon.url}/v1/files?uri=${encodeURIComponent(imageUri)}&raw=1&token=admin-token`);
    expect(rawRes.status).toBe(200);
    expect(rawRes.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await rawRes.arrayBuffer())).toEqual(pngBytes);

    // 2. Start chat with image attachment; read SSE incrementally so we can answer clarify_request mid-run.
    const chatRes = await fetch(`${daemon.url}/v1/agent/chat`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        workspaceId: 'ws-media',
        sessionId: 'sess-media',
        runId: 'run-media-1',
        message: 'Build a mindmap from this screenshot',
        attachments: [{ id: 'att-1', path: imageUri, fileName: 'shot.png', mimeType: 'image/png' }],
      }),
    });
    expect(chatRes.status).toBe(200);
    const reader = chatRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = '';
    let allSse = '';
    let answeredClarify = false;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      sseBuffer += chunk;
      allSse += chunk;
      if (!answeredClarify && sseBuffer.includes('event: clarify_request')) {
        const match = /event: clarify_request\ndata: ([^\n]+)/.exec(sseBuffer);
        if (match) {
          answeredClarify = true;
          const reqPayload = JSON.parse(match[1]) as { id: string; question: string };
          expect(reqPayload.question).toBe('Proceed with grid layout?');
          const attention = (id: string) => fetch(`${daemon.url}/v1/agent/runs?attention=1&workspaceId=${id}`, {
            headers: authHeaders,
          }).then((response) => response.json());
          expect(await attention('ws-other')).toEqual({ ok: true, attention: [] });
          expect(await attention('ws-media')).toMatchObject({ attention: [{
            workspaceId: 'ws-media', sessionId: 'sess-media', runId: 'run-media-1', requestId: reqPayload.id,
          }] });
          for (const role of ['viewer', 'editor', 'collaborator']) {
            const response = await fetch(`${daemon.url}/v1/shares`, {
              method: 'POST', headers: authHeaders,
              body: JSON.stringify({ workspaceId: 'ws-media', role, label: role }),
            });
            const { share } = await response.json() as { share: { token: string } };
            const headers = { Authorization: `Bearer ${share.token}` };
            const path = `${daemon.url}/v1/agent/runs?attention=1&workspaceId=ws-media`;
            const own = await fetch(path, { headers });
            expect(own.status).toBe(role === 'collaborator' ? 200 : 403);
            if (own.ok) expect(await own.json()).toMatchObject({ attention: [{ requestId: reqPayload.id }] });
            const mixed = await fetch(`${path}&workspaceId=ws-other`, { headers });
            expect(mixed.status).toBe(403);
          }
          const answerRes = await fetch(`${daemon.url}/v1/agent/clarify`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({
              workspaceId: 'ws-media',
              sessionId: 'sess-media',
              runId: 'run-media-1',
              requestId: reqPayload.id,
              answer: 'Yes, go ahead',
            }),
          });
          expect(answerRes.status).toBe(200);
          expect(JSON.stringify(await attention('ws-media'))).not.toContain(reqPayload.id);
        }
      }
    }

    expect(answeredClarify).toBe(true);
    expect(allSse).toContain('Mindmap arranged!');

    // Verify model received the resolved local attachment path in step 1 and the clarify answer in step 2.
    expect(JSON.stringify(llmBodies[0].messages)).toContain('shot.png');
    expect(JSON.stringify(llmBodies[1].messages)).toContain('Yes, go ahead');

    // Verify mindmap node was created and persisted.
    const canvasStore = createCanvasCompatibilityStore(daemon.storage.canvas);
    const canvas = await canvasStore.readCanvas('ws-media');
    expect(canvas?.nodes).toHaveLength(1);
    expect(canvas?.nodes?.[0]).toMatchObject({ type: 'mindmap', title: 'Launch Plan' });

    // Verify attachment metadata persisted on stored user message.
    const conv = await daemon.storage.conversations.read('ws-media', 'sess-media');
    const storedUser = conv?.messages[0] as unknown as { attachments?: Array<{ path: string }> };
    expect(storedUser.attachments?.[0]?.path).toBe(imageUri);
  });

  it('mounts builtInToolSearchPlugin without MCP config so deferred tools stay out of the initial prompt', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'vps-tool-search-test-'));
    cleanups.push(() => rm(tempRoot, { recursive: true, force: true }));
    const prevThreshold = process.env.PULSE_CODER_TOOL_SEARCH_THRESHOLD;
    process.env.PULSE_CODER_TOOL_SEARCH_THRESHOLD = '0';
    cleanups.push(async () => {
      if (prevThreshold === undefined) delete process.env.PULSE_CODER_TOOL_SEARCH_THRESHOLD;
      else process.env.PULSE_CODER_TOOL_SEARCH_THRESHOLD = prevThreshold;
    });
    const dataDir = join(tempRoot, 'data');
    const workDir = join(tempRoot, 'work');
    process.env.HOME = join(tempRoot, 'home');
    await mkdir(workDir, { recursive: true });

    const seenToolNames: string[][] = [];
    const mockLlm = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        tools?: Array<{ function?: { name?: string }; name?: string }>;
      };
      seenToolNames.push(
        (body.tools ?? []).map((t) => t.function?.name ?? t.name ?? '').filter(Boolean),
      );
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      const baseChunk = {
        id: 'chatcmpl-ts-1',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'mock-model',
      };
      res.write(
        `data: ${JSON.stringify({ ...baseChunk, choices: [{ index: 0, delta: { role: 'assistant', content: 'Ready.' }, finish_reason: null }] })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ ...baseChunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });

    await new Promise<void>((resolve) => mockLlm.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => mockLlm.close(() => resolve())));
    const llmAddr = mockLlm.address();
    const llmPort = typeof llmAddr === 'object' && llmAddr ? llmAddr.port : 0;

    process.env.PULSE_AGENT_PROVIDER = 'openai';
    process.env.PULSE_AGENT_API_KEY = 'test-key';
    process.env.PULSE_AGENT_BASE_URL = `http://127.0.0.1:${llmPort}/v1`;
    process.env.PULSE_AGENT_MODEL = 'mock-model';

    const daemon = await startVpsDaemon({
      host: '127.0.0.1',
      port: 0,
      token: 'admin-token',
      dataDir,
      workDir,
    });
    cleanups.push(() => daemon.close());

    const res = await fetch(`${daemon.url}/v1/agent/chat`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        workspaceId: 'ws-defer',
        sessionId: 'sess-defer',
        runId: 'run-defer-1',
        message: 'Say ready.',
      }),
    });
    expect(res.status).toBe(200);
    await res.text();

    expect(seenToolNames).toHaveLength(1);
    const initialTools = seenToolNames[0];
    expect(initialTools).toContain('tool_search_tool_bm25');
    expect(initialTools).toContain('bash');
    expect(initialTools).toContain('canvas_create_node');
    expect(initialTools).not.toContain('web_search');
    expect(initialTools).not.toContain('web_fetch');
    expect(initialTools).not.toContain('browser_read_page');
  });

  it('dispatches /v1/scheduled/tasks, /v1/agent/prompt-profile, and /v1/agent/memory HTTP routes', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'pulse-vps-admin-routes-data-'));
    const workDir = await mkdtemp(join(tmpdir(), 'pulse-vps-admin-routes-work-'));
    cleanups.push(async () => {
      await rm(dataDir, { recursive: true, force: true });
      await rm(workDir, { recursive: true, force: true });
    });

    const daemon = await startVpsDaemon({
      host: '127.0.0.1',
      port: 0,
      token: 'admin-token',
      dataDir,
      workDir,
    });
    cleanups.push(() => daemon.close());

    const headers = { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' };

    // 1. /v1/scheduled/tasks CRUD (regression for server.ts route dispatch)
    const createTask = await fetch(`${daemon.url}/v1/scheduled/tasks`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        title: 'Daily Digest',
        prompt: 'Summarize today',
        schedule: { kind: 'daily', timeOfDay: '09:00' },
      }),
    });
    expect(createTask.status).toBe(200);
    const created = (await createTask.json()) as { ok: boolean; task: { id: string; title: string; enabled: boolean } };
    expect(created.ok).toBe(true);
    expect(created.task.title).toBe('Daily Digest');

    const patchTask = await fetch(`${daemon.url}/v1/scheduled/tasks/${encodeURIComponent(created.task.id)}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ enabled: false }),
    });
    expect(patchTask.status).toBe(200);
    expect(((await patchTask.json()) as { task: { enabled: boolean } }).task.enabled).toBe(false);

    const listTasks = await fetch(`${daemon.url}/v1/scheduled/tasks`, { headers });
    expect(listTasks.status).toBe(200);
    expect(((await listTasks.json()) as { tasks: Array<{ id: string }> }).tasks.map((t) => t.id)).toContain(
      created.task.id,
    );

    const delTask = await fetch(`${daemon.url}/v1/scheduled/tasks/${encodeURIComponent(created.task.id)}`, {
      method: 'DELETE',
      headers,
    });
    expect(delTask.status).toBe(200);

    // 2. /v1/agent/prompt-profile GET / PUT / DELETE
    const putProfile = await fetch(`${daemon.url}/v1/agent/prompt-profile`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ preset: 'concise', customPrompt: 'Always cite file paths.' }),
    });
    expect(putProfile.status).toBe(200);
    expect(await putProfile.json()).toMatchObject({
      ok: true,
      profile: { preset: 'concise', customPrompt: 'Always cite file paths.' },
    });

    const resetProfile = await fetch(`${daemon.url}/v1/agent/prompt-profile`, {
      method: 'DELETE',
      headers,
    });
    expect(resetProfile.status).toBe(200);
    expect(await resetProfile.json()).toMatchObject({
      ok: true,
      profile: { preset: 'balanced', customPrompt: '' },
    });

    // 3. /v1/agent/memory POST / GET / DELETE
    const postMem = await fetch(`${daemon.url}/v1/agent/memory?scope=workspace&workspaceId=ws-mem`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ content: 'Deploy via pnpm build', kind: 'rule' }),
    });
    expect(postMem.status).toBe(200);
    const savedMem = (await postMem.json()) as { ok: boolean; entry: { id: string } };
    expect(savedMem.ok).toBe(true);

    const getMem = await fetch(`${daemon.url}/v1/agent/memory?scope=workspace&workspaceId=ws-mem`, { headers });
    expect(getMem.status).toBe(200);
    expect(((await getMem.json()) as { entries: Array<{ id: string }> }).entries.map((e) => e.id)).toContain(
      savedMem.entry.id,
    );

    const delMem = await fetch(
      `${daemon.url}/v1/agent/memory?scope=workspace&workspaceId=ws-mem&id=${encodeURIComponent(savedMem.entry.id)}`,
      { method: 'DELETE', headers },
    );
    expect(delMem.status).toBe(200);
    expect(await delMem.json()).toMatchObject({ ok: true, removed: 1 });
  });

  it('relays desktop capability tools to an online Mac SSE client and degrades cleanly when offline', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'pulse-vps-relay-agent-data-'));
    const workDir = await mkdtemp(join(tmpdir(), 'pulse-vps-relay-agent-work-'));
    cleanups.push(async () => {
      await rm(dataDir, { recursive: true, force: true });
      await rm(workDir, { recursive: true, force: true });
    });

    const observedToolResults: string[] = [];
    let callIdx = 0;

    const mockLlm = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as {
        messages?: Array<{ role?: string; content?: unknown }>;
      };
      for (const msg of body.messages ?? []) {
        if (msg.role === 'tool') {
          observedToolResults.push(typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content));
        }
      }
      callIdx += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      const baseChunk = {
        id: `chatcmpl-relay-${callIdx}`,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'mock-model',
      };
      // Odd calls invoke browser_read_page; even calls finish the turn.
      if (callIdx % 2 === 1) {
        const calls = [
          {
            index: 0,
            id: `call_browser_${callIdx}`,
            type: 'function',
            function: {
              name: 'browser_read_page',
              arguments: JSON.stringify({}),
            },
          },
        ];
        res.write(
          `data: ${JSON.stringify({ ...baseChunk, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: calls }, finish_reason: null }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ ...baseChunk, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
        );
      } else {
        res.write(
          `data: ${JSON.stringify({ ...baseChunk, choices: [{ index: 0, delta: { role: 'assistant', content: 'Done.' }, finish_reason: null }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ ...baseChunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
        );
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });

    await new Promise<void>((resolve) => mockLlm.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => mockLlm.close(() => resolve())));
    const llmAddr = mockLlm.address();
    const llmPort = typeof llmAddr === 'object' && llmAddr ? llmAddr.port : 0;

    process.env.PULSE_AGENT_PROVIDER = 'openai';
    process.env.PULSE_AGENT_API_KEY = 'test-key';
    process.env.PULSE_AGENT_BASE_URL = `http://127.0.0.1:${llmPort}/v1`;
    process.env.PULSE_AGENT_MODEL = 'mock-model';
    // Keep threshold high so browser_read_page is directly callable without needing an extra tool_search step.
    process.env.PULSE_CODER_TOOL_SEARCH_THRESHOLD = '999';

    const daemon = await startVpsDaemon({
      host: '127.0.0.1',
      port: 0,
      token: 'admin-token',
      dataDir,
      workDir,
    });
    cleanups.push(() => daemon.close());

    const headers = { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' };

    // 1. Offline: no Mac SSE client connected -> capability_unavailable.
    const offlineChat = await fetch(`${daemon.url}/v1/agent/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        workspaceId: 'ws-relay',
        sessionId: 'sess-relay-off',
        runId: 'run-relay-off',
        message: 'Read active browser tab',
      }),
    });
    expect(offlineChat.status).toBe(200);
    await offlineChat.text();
    expect(observedToolResults.some((item) => item.includes('capability_unavailable'))).toBe(true);

    // 2. Online: connect simulated Mac Desktop SSE relay client for ws-relay.
    const relayAbort = new AbortController();
    cleanups.push(async () => {
      relayAbort.abort();
    });
    const sseRes = await fetch(`${daemon.url}/v1/runtime/relay/events?workspaceId=ws-relay`, {
      headers: { Authorization: 'Bearer admin-token', Accept: 'text/event-stream' },
      signal: relayAbort.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const pump = (async () => {
      let buf = '';
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx = buf.indexOf('\n\n');
          while (idx !== -1) {
            const frame = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const dataLine = frame.split('\n').find((line) => line.startsWith('data:'));
            if (frame.includes('event: capability_call') && dataLine) {
              const payload = JSON.parse(dataLine.slice(5).trim()) as { id: string; name: string };
              await fetch(`${daemon.url}/v1/runtime/relay/respond`, {
                method: 'POST',
                headers,
                body: JSON.stringify({
                  id: payload.id,
                  ok: true,
                  value: { title: 'Pulse Spec Page', text: 'Live content from Mac browser' },
                }),
              });
            }
            idx = buf.indexOf('\n\n');
          }
        }
      } catch {
        /* aborted on cleanup */
      }
    })();

    // Give the SSE subscription a tick to register.
    await new Promise((r) => setTimeout(r, 40));

    const onlineChat = await fetch(`${daemon.url}/v1/agent/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        workspaceId: 'ws-relay',
        sessionId: 'sess-relay-on',
        runId: 'run-relay-on',
        message: 'Read active browser tab now',
      }),
    });
    expect(onlineChat.status).toBe(200);
    await onlineChat.text();

    relayAbort.abort();
    await pump;

    expect(observedToolResults.some((item) => item.includes('Live content from Mac browser'))).toBe(true);
  });

  it('supersedes duplicate session follow-ups and cancels pending session follow-ups when the user sends a new message', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'vps-agent-followup-test-'));
    cleanups.push(() => rm(tempRoot, { recursive: true, force: true }));
    const dataDir = join(tempRoot, 'data');
    const workDir = join(tempRoot, 'work');
    await mkdir(workDir, { recursive: true });

    const llmServer = createServer(async (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-fu',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'Merged and deployed.' }, finish_reason: null }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-fu',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
    await new Promise<void>((resolve) => llmServer.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => llmServer.close(() => resolve())));
    const llmAddr = llmServer.address();
    const llmPort = typeof llmAddr === 'object' && llmAddr ? llmAddr.port : 0;

    process.env.PULSE_AGENT_PROVIDER = 'openai';
    process.env.PULSE_AGENT_API_KEY = 'test-key';
    process.env.PULSE_AGENT_BASE_URL = `http://127.0.0.1:${llmPort}/v1`;
    process.env.PULSE_AGENT_MODEL = 'mock-model';

    const daemon = await startVpsDaemon({
      host: '127.0.0.1',
      port: 0,
      token: 'admin-token',
      dataDir,
      workDir,
    });
    cleanups.push(() => daemon.close());

    const headers = {
      Authorization: 'Bearer admin-token',
      'Content-Type': 'application/json',
    };

    const firstRes = await fetch(`${daemon.url}/v1/triggers`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        kind: 'followup',
        title: 'Check H5 build',
        prompt: 'Check H5 build',
        workspaceId: 'ws-fu',
        sessionId: 'sess-fu',
        delayMinutes: 10,
      }),
    });
    expect(firstRes.status).toBe(200);
    const first = ((await firstRes.json()) as { trigger: { id: string } }).trigger;

    const secondRes = await fetch(`${daemon.url}/v1/triggers`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        kind: 'followup',
        title: 'Confirm MR #1443',
        prompt: 'Confirm MR #1443',
        workspaceId: 'ws-fu',
        sessionId: 'sess-fu',
        delayMinutes: 10,
      }),
    });
    expect(secondRes.status).toBe(200);
    const second = ((await secondRes.json()) as { trigger: { id: string } }).trigger;

    const otherRes = await fetch(`${daemon.url}/v1/triggers`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        kind: 'followup',
        title: 'Other session check',
        prompt: 'Check other session',
        workspaceId: 'ws-fu',
        sessionId: 'sess-other',
        delayMinutes: 10,
      }),
    });
    expect(otherRes.status).toBe(200);
    const other = ((await otherRes.json()) as { trigger: { id: string } }).trigger;

    const listBefore = (await (await fetch(`${daemon.url}/v1/triggers`, { headers })).json()) as {
      triggers: Array<{ id: string }>;
    };
    expect(listBefore.triggers.map((t) => t.id)).not.toContain(first.id);
    expect(listBefore.triggers.map((t) => t.id)).toContain(second.id);
    expect(listBefore.triggers.map((t) => t.id)).toContain(other.id);

    const chatRes = await fetch(`${daemon.url}/v1/agent/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        workspaceId: 'ws-fu',
        sessionId: 'sess-fu',
        runId: 'run-fu-1',
        message: '合并发布吧',
      }),
    });
    expect(chatRes.status).toBe(200);
    await chatRes.text();

    const listAfter = (await (await fetch(`${daemon.url}/v1/triggers`, { headers })).json()) as {
      triggers: Array<{ id: string }>;
    };
    expect(listAfter.triggers.map((t) => t.id)).not.toContain(second.id);
    expect(listAfter.triggers.map((t) => t.id)).toContain(other.id);

    // An external desktop peer claiming the chat-room lease also cancels stale follow-ups for its session
    const peerClaim = await fetch(`${daemon.url}/v1/chat-room/claim`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        workspaceId: 'ws-fu',
        conversationId: 'sess-other',
        clientId: 'peer-mac-client',
        senderName: 'Peer Mac',
      }),
    });
    expect(peerClaim.status).toBe(200);
    // cancelSessionFollowups runs asynchronously on the trigger queue; wait a tick and verify
    await new Promise((resolve) => setTimeout(resolve, 40));
    const listAfterPeerClaim = (await (await fetch(`${daemon.url}/v1/triggers`, { headers })).json()) as {
      triggers: Array<{ id: string }>;
    };
    expect(listAfterPeerClaim.triggers.map((t) => t.id)).not.toContain(other.id);
  });
});
