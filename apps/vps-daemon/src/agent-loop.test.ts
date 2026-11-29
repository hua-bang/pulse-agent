import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCanvasCompatibilityStore } from '@pulse-coder/storage/canvas';
import { startVpsDaemon, type RunningVpsDaemon } from './server.js';

describe('vps-daemon lightweight agent loop', () => {
  const cleanups: Array<() => Promise<void>> = [];

  const originalHome = process.env.HOME;

  afterEach(async () => {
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

    // Local mock OpenAI-compatible SSE server:
    // Step 1 -> emits tool calls for load_skill, canvas_create_node, and bash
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
    expect(toolMessages.map((m) => m.tool_call_id).sort()).toEqual(['call_bash', 'call_canvas', 'call_skill']);
    expect(JSON.stringify(toolMessages)).toContain('hello-vps');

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

    // Model only received the edited user message (prior turn was truncated).
    const turn2Users = llmBodies[1].messages.filter((m) => m.role === 'user');
    expect(turn2Users).toHaveLength(1);
    expect(turn2Users[0].content).toBe('Edited first question');

    const convAfter2 = await daemon.storage.conversations.read('ws-ctx', 'sess-ctx');
    expect(convAfter2?.messages).toHaveLength(2);
    expect((convAfter2?.messages[0] as unknown as { content?: string }).content).toBe('Edited first question');
    expect((convAfter2?.messages[1] as unknown as { content?: string }).content).toBe('reply-2');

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
});
