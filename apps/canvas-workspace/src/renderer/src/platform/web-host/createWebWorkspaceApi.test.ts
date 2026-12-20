// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { upsertSavedWebWorkspace, removeSavedWebWorkspace } from './webWorkspaceList';
import { parseInviteInput } from './authGate';
import { createWebWorkspaceApi } from './createWebWorkspaceApi';
import type { WebHostAuthSession } from './types';

function createSession(overrides: Partial<WebHostAuthSession> = {}): WebHostAuthSession {
  return {
    endpoint: 'https://vps.example.test',
    token: 'tok-test',
    role: 'admin',
    senderName: 'Jasper',
    clientId: 'web-client-1',
    version: '0.2.0',
    ...overrides,
  };
}

describe('createWebWorkspaceApi', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('builds workspace manifest from scoped share token and enforces viewer read-only save', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, result: { items: [], nextCursor: undefined } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const api = createWebWorkspaceApi(
      createSession({ role: 'viewer', workspaceId: 'ws-shared', shareLabel: 'Shared Canvas' }),
    );

    expect(api.version).toBe('0.2.0');

    const manifest = await api.store.load('__workspaces__');
    expect(manifest.ok).toBe(true);
    expect(manifest.data).toMatchObject({
      activeId: 'ws-shared',
      workspaces: [{ id: 'ws-shared', name: 'Shared Canvas' }],
    });

    const saveResult = await api.store.save('ws-shared', { nodes: [], edges: [], revision: 7 });
    expect(saveResult.ok).toBe(true);
    expect(saveResult.revision).toBe(7);
    expect(fetchMock).not.toHaveBeenCalled();

    const writeFile = await api.file.write('notes/a.md', 'hello');
    expect(writeFile.ok).toBe(false);
  });

  it('forwards remoteVps presence and chat-room calls with Bearer auth', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      expect((init?.headers as Record<string, string>)?.Authorization).toBe('Bearer tok-test');
      if (url.includes('/v1/agent/status')) {
        return new Response(
          JSON.stringify({ ok: true, available: true, cwd: '/root/project-ws1' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v1/presence')) {
        return new Response(
          JSON.stringify({
            ok: true,
            peers: [
              { clientId: 'web-client-1', name: 'Jasper', role: 'admin', updatedAt: 100 },
              { clientId: 'mac-2', name: 'Alex', role: 'collaborator', updatedAt: 100 },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v1/chat-room/enqueue')) {
        return new Response(
          JSON.stringify({
            ok: true,
            claimed: false,
            queuedItem: { id: 'q1', clientId: 'web-client-1', senderName: 'Jasper', message: 'hi', createdAt: 1 },
            snapshot: { activeTurn: null, queue: [] },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const api = createWebWorkspaceApi(createSession());

    const cfg = await api.remoteVps.getConfig('ws-1');
    expect(cfg.ok).toBe(true);
    expect(cfg.config?.kind).toBe('vps');
    expect(cfg.config?.remoteWorkspaceId).toBe('ws-1');
    expect(cfg.config?.cwd).toBe('/root/project-ws1');

    const presence = await api.remoteVps.getPresence?.('ws-1');
    expect(presence?.ok).toBe(true);
    expect(presence?.peers.find((p) => p.clientId === 'web-client-1')?.self).toBe(true);
    expect(presence?.peers.find((p) => p.clientId === 'mac-2')?.self).toBe(false);

    // Web host short-circuits enqueue to fallback: true so daemon AgentRunHub owns server-side queuing.
    const enqueued = await api.remoteVps.enqueueChatRoom?.('ws-1', 'conv-1', 'hi');
    expect(enqueued).toEqual({ ok: true, fallback: true });
  });

  it('guards shell.openExternal to http/https URLs only', async () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const api = createWebWorkspaceApi(createSession());

    const blocked = await api.shell.openExternal('javascript:alert(1)');
    expect(blocked.ok).toBe(false);
    expect(openSpy).not.toHaveBeenCalled();

    const allowed = await api.shell.openExternal('https://example.com');
    expect(allowed.ok).toBe(true);
    expect(openSpy).toHaveBeenCalledWith('https://example.com', '_blank', 'noopener,noreferrer');
  });

  it('decodes native pulse-share://v1/<base64url> invite codes and ?invite= URLs', () => {
    const payload = {
      v: 1,
      endpoint: 'https://my-vps.ts.net',
      workspaceId: 'ws-demo',
      token: 'sh_secret_123',
      role: 'collaborator',
    };
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const fromChat = parseInviteInput(`快加入我的画布：pulse-share://v1/${encoded} 试试看`);
    expect(fromChat).toEqual({ endpoint: 'https://my-vps.ts.net', token: 'sh_secret_123', workspaceId: 'ws-demo' });

    const fromWebUrl = parseInviteInput(`https://pulse-canvas-web.pages.dev/?invite=${encoded}`);
    expect(fromWebUrl).toEqual({ endpoint: 'https://my-vps.ts.net', token: 'sh_secret_123', workspaceId: 'ws-demo' });

    const fromDeepLink = parseInviteInput(`点此加入：pulse-canvas://join?code=${encoded}`);
    expect(fromDeepLink).toEqual({ endpoint: 'https://my-vps.ts.net', token: 'sh_secret_123', workspaceId: 'ws-demo' });
  });

  it('normalizes desktop absolute file paths to pulse-remote:/// URIs and blocks out-of-scope paths', async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      requestedUrls.push(url);
      return new Response(
        JSON.stringify({
          ok: true,
          uri: 'pulse-remote:///ws-1/notes/DAG.md',
          version: 'sha256:abc',
          base64: Buffer.from('# Hello', 'utf8').toString('base64'),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const api = createWebWorkspaceApi(createSession({ workspaceId: 'ws-1' }));
    const res = await api.file.read('/Users/bytedance/.pulse/workspaces/ws-1/notes/DAG.md');
    expect(res.ok).toBe(true);
    expect(res.content).toBe('# Hello');
    expect(requestedUrls[0]).toContain(encodeURIComponent('pulse-remote:///ws-1/notes/DAG.md'));

    const outside = await api.file.read('/Users/bytedance/Desktop/secret.txt');
    expect(outside.ok).toBe(false);
    expect(requestedUrls).toHaveLength(1);
  });

  it('unwraps nested AgentScopeRef { scope: { kind: workspace, workspaceId } } for conversation RPCs', async () => {
    const rpcCalls: Array<{ method: string; args: unknown[] }> = [];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.body) {
        const parsed = JSON.parse(String(init.body)) as { method: string; args: unknown[] };
        rpcCalls.push(parsed);
        if (parsed.method === 'conversationScopes.read') {
          return new Response(JSON.stringify({ ok: true, result: { currentSessionId: 'sess-1' } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (parsed.method === 'conversations.read') {
          return new Response(JSON.stringify({ ok: true, result: { messages: [] } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
      }
      return new Response(JSON.stringify({ ok: true, result: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const api = createWebWorkspaceApi(createSession({ workspaceId: 'ws-1' }));
    const history = await api.agent.getHistory({ scope: { kind: 'workspace', workspaceId: 'ws-1' } });
    expect(history.ok).toBe(true);
    expect(rpcCalls[0]).toEqual({ method: 'conversationScopes.read', args: ['ws-1'] });
    expect(rpcCalls[1]).toEqual({ method: 'conversations.read', args: ['ws-1', 'sess-1'] });
  });

  it('routes status, attach, room and control requests to the saved conversation host', async () => {
    const workspaceId = 'ws-peer';
    const scope = { kind: 'workspace' as const, workspaceId };
    const api = createWebWorkspaceApi(createSession({ workspaceId: 'ws-primary' }));
    const requests: string[] = [];
    const stream = new TransformStream<Uint8Array, Uint8Array>();
    upsertSavedWebWorkspace({ workspaceId, endpoint: 'https://peer.test', token: 'peer-token' });
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      requests.push([url.origin, new Headers(init?.headers).get('Authorization'), url.pathname].join(' '));
      if (url.pathname.endsWith('/events')) return new Response(stream.readable);
      if (url.pathname.endsWith('/runs')) {
        return Response.json({
          conversationSessionIds: ['s'],
          active: { runId: 'r', status: 'running', seq: 4, prompt: 'hi', text: 'First', tools: [] },
        });
      }
      return Response.json({ ok: true, aborted: true, result: { messages: [] } });
    };
    try {
      await api.remoteVps.getChatRoomState?.(workspaceId, 's');
      expect(await api.agent.getScopeRunStatus({ scope }, 's')).toMatchObject({ active: true });
      expect(await api.agent.getScopeRunningSessions({ scope })).toMatchObject({ conversationSessionIds: ['s'] });
      expect(await api.agent.conversationAttach(scope, 's')).toMatchObject({ running: true });
      expect(await api.agent.conversationClarifyAnswer(scope, 's', 'q', 'yes')).toMatchObject({ ok: true });
      expect(await api.agent.conversationAbort(scope, 's')).toMatchObject({ ok: true });
      expect(requests.length).toBeGreaterThanOrEqual(7);
      expect(requests.filter(url => !url.startsWith('https://peer.test Bearer peer-token '))).toEqual([]);
      const writer = stream.writable.getWriter();
      await writer.write(new TextEncoder().encode('id: 5\nevent: complete\ndata: {"ok":true}\n\n'));
    } finally {
      removeSavedWebWorkspace(workspaceId);
    }
  });

  it('reuses one queued run ID after a dropped acknowledgement without replacing the foreground stream', async () => {
    const scope = { kind: 'workspace' as const, workspaceId: 'ws' };
    const api = createWebWorkspaceApi(createSession());
    const stream = new TransformStream<Uint8Array, Uint8Array>();
    const bodies: string[] = [];
    let signal: AbortSignal | null | undefined;
    globalThis.fetch = async (_, init) => {
      if (new Headers(init?.headers).get('Accept') === 'application/json') {
        bodies.push(String(init?.body));
        if (bodies.length === 1) throw new TypeError('dropped acknowledgement');
        return Response.json({ ok: true, runId: 'queued' });
      }
      signal = init?.signal;
      return new Response(stream.readable);
    };
    await api.agent.conversationChat(scope, 's', 'first');
    const input = {
      message: 'second', trace: { runId: 'queued', submittedAt: 1 },
      requestContext: { expectedConversationSessionId: 's', executionMode: 'ask' as const },
      attachments: [{ id: 'img', path: 'pulse-remote:///ws/images/x.png', fileName: 'x.png', status: 'ready' as const }],
    };
    expect(await api.agent.conversationEnqueue?.(scope, 's', input)).toMatchObject({ ok: true, runId: 'queued' });
    expect(bodies[0]).toBe(bodies[1]);
    expect(JSON.parse(bodies[0])).toMatchObject({
      sessionId: 's', runId: 'queued', attachments: input.attachments, requestContext: { executionMode: 'ask' },
    });
    expect(signal?.aborted).toBe(false);
    await stream.writable.getWriter().write(new TextEncoder().encode('id: 1\nevent: complete\ndata: {"ok":true}\n\n'));
  });

  it('streams /v1/agent/chat SSE events into onTextDelta, onToolCall, onToolResult, and onChatComplete', async () => {
    const ssePayload = [
      'event: text_delta\ndata: {"delta":"Hello "}\n\n',
      'event: tool_call\ndata: {"toolCallId":"tc-1","name":"canvas_create_node","args":{"title":"Plan"}}\n\n',
      'event: tool_result\ndata: {"toolCallId":"tc-1","name":"canvas_create_node","status":"succeeded","result":"{\\"ok\\":true}"}\n\n',
      'event: text_delta\ndata: {"delta":"world"}\n\n',
      'event: complete\ndata: {"ok":true,"response":"Hello world","runId":"r1"}\n\n',
    ].join('');

    const fetchMock = vi.fn(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(ssePayload));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const api = createWebWorkspaceApi(createSession({ workspaceId: 'ws-1' }));
    const deltas: string[] = [];
    const tools: string[] = [];
    const results: string[] = [];
    let completed: { ok: boolean; response?: string } | null = null;

    api.agent.onTextDelta('sess-stream', (d) => deltas.push(d));
    api.agent.onToolCall('sess-stream', (t) => tools.push(t.name));
    api.agent.onToolResult('sess-stream', (r) => results.push(`${r.name}:${r.status}`));
    const donePromise = new Promise<void>((resolve) => {
      api.agent.onChatComplete('sess-stream', (res) => {
        completed = res;
        resolve();
      });
    });

    const started = await api.agent.conversationChat(
      { kind: 'workspace', workspaceId: 'ws-1' },
      'sess-stream',
      'Make a plan',
      [],
      undefined,
      undefined,
      undefined,
      { runId: 'r1', submittedAt: 1 },
    );
    expect(started.ok).toBe(true);
    await donePromise;
    expect(deltas.join('')).toBe('Hello world');
    expect(tools).toEqual(['canvas_create_node']);
    expect(results).toEqual(['canvas_create_node:succeeded']);
    expect(completed).toMatchObject({ ok: true, response: 'Hello world' });
  });

  it.each(['chat', 'canvas', 'cards'])('only requests interactive Workers on the H5 Agent page (%s)', async tab => {
    const data = document.documentElement.dataset;
    const bodies: { interactiveWorkers?: boolean }[] = [];
    vi.stubGlobal('innerWidth', 390);
    data.pulseWeb = 'true';
    data.pulseH5Tab = tab;
    try {
      globalThis.fetch = vi.fn(async (url, init) => {
        if (String(url).endsWith('/v1/agent/chat')) bodies.push(JSON.parse(String(init?.body)));
        return new Response('event: complete\ndata: {"ok":true,"response":"ok"}\n\n', {
          headers: { 'Content-Type': 'text/event-stream' },
        });
      });
      const api = createWebWorkspaceApi(createSession());
      await api.agent.conversationChat({ kind: 'workspace', workspaceId: 'ws' }, 'example', 'hello', []);
      expect(bodies).toHaveLength(1);
      expect(bodies[0].interactiveWorkers).toBe(tab === 'chat' ? true : undefined);
    } finally {
      delete data.pulseH5Tab;
      delete data.pulseWeb;
      vi.unstubAllGlobals();
    }
  });

  it('connects Web PTY spawn/stream/write/exit to /v1/pty/* and blocks viewer role', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/v1/pty/spawn')) {
        return new Response(JSON.stringify({ ok: true, pid: 1234, reused: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/v1/pty/term-1/stream')) {
        const sse = 'event: data\ndata: {"data":"$ ls\\r\\n"}\n\nevent: exit\ndata: {"exitCode":0}\n\n';
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(sse));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const viewerApi = createWebWorkspaceApi(createSession({ role: 'viewer', workspaceId: 'ws-1' }));
    const blocked = await viewerApi.pty.spawn('term-1', 80, 24);
    expect(blocked.ok).toBe(false);

    const api = createWebWorkspaceApi(createSession({ role: 'collaborator', workspaceId: 'ws-1' }));
    const chunks: string[] = [];
    const exitPromise = new Promise<number>((resolve) => {
      api.pty.onExit('term-1', resolve);
    });
    api.pty.onData('term-1', (d) => chunks.push(d));

    const spawned = await api.pty.spawn('term-1', 80, 24);
    expect(spawned).toEqual({ ok: true, pid: 1234, reused: false, leaseId: expect.any(String) });
    const exitCode = await exitPromise;
    expect(exitCode).toBe(0);
    expect(chunks.join('')).toContain('$ ls');

    // Lease release (unmount/refresh) detaches locally without killing the daemon PTY.
    api.pty.kill('term-1', spawned.leaseId);
    const killUrlsAfterDetach = fetchMock.mock.calls
      .map(([u]) => (typeof u === 'string' ? u : u.toString()))
      .filter((u) => u.endsWith('/v1/pty/term-1/kill'));
    expect(killUrlsAfterDetach).toHaveLength(0);

    // Explicit kill (no leaseId) terminates the remote PTY.
    api.pty.kill('term-1');
    const killUrlsAfterExplicit = fetchMock.mock.calls
      .map(([u]) => (typeof u === 'string' ? u : u.toString()))
      .filter((u) => u.endsWith('/v1/pty/term-1/kill'));
    expect(killUrlsAfterExplicit).toHaveLength(1);
  });

  it('reads and writes UTF-8 remote files without Node Buffer and maps write conflicts', async () => {
    const savedBodies: Array<{ base64?: string; expectedVersion?: string }> = [];
    const sample = '# 一期最小范围与报价方案 V1.0\n| # | 问题 |\n|---|---|\n| 1 | 询价量 |\n';
    const sampleBase64 = Buffer.from(sample, 'utf8').toString('base64');
    let writeCount = 0;

    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/v1/files') && (init?.method ?? 'GET') === 'GET') {
        return new Response(
          JSON.stringify({
            ok: true,
            uri: 'pulse-remote:///ws-1/notes/plan.md',
            version: 'sha256:v1',
            base64: sampleBase64,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v1/files') && init?.method === 'PUT') {
        writeCount += 1;
        savedBodies.push(JSON.parse(String(init.body ?? '{}')) as { base64?: string; expectedVersion?: string });
        if (writeCount === 2) {
          return new Response(
            JSON.stringify({ ok: false, code: 'file_write_conflict', message: 'External change' }),
            { status: 409, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            uri: 'pulse-remote:///ws-1/notes/plan.md',
            version: 'sha256:v2',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const api = createWebWorkspaceApi(createSession({ role: 'collaborator', workspaceId: 'ws-1' }));
    const originalBuffer = globalThis.Buffer;
    (globalThis as { Buffer?: typeof Buffer }).Buffer = undefined;
    try {
      const readRes = await api.file.read('pulse-remote:///ws-1/notes/plan.md');
      expect(readRes).toEqual({ ok: true, content: sample, version: 'sha256:v1' });

      const writeRes = await api.file.write('pulse-remote:///ws-1/notes/plan.md', sample, 'sha256:v1');
      expect(writeRes).toEqual({ ok: true, version: 'sha256:v2' });
      expect(savedBodies[0]).toEqual({ base64: sampleBase64, expectedVersion: 'sha256:v1' });

      const conflictRes = await api.file.write('pulse-remote:///ws-1/notes/plan.md', sample, 'sha256:v1');
      expect(conflictRes).toMatchObject({ ok: false, conflict: true, code: 'file_write_conflict' });
    } finally {
      globalThis.Buffer = originalBuffer;
    }
  });

  it('lists all saved shared workspaces in the manifest and switches credentials when selecting another', async () => {
    window.localStorage.setItem(
      'pulse.webHost.workspaces.v1',
      JSON.stringify([
        {
          workspaceId: 'ws-1',
          workspaceName: 'wayzao',
          endpoint: 'http://127.0.0.1:4770',
          token: 'sh-1',
          senderName: 'Jasper',
        },
        {
          workspaceId: 'ws-2',
          workspaceName: 'Design Review',
          endpoint: 'https://vps2.example.test',
          token: 'sh-2',
          senderName: 'Jasper',
        },
      ]),
    );
    const reloadSpy = vi.fn();
    const originalReload = window.location.reload;
    Object.defineProperty(window.location, 'reload', { value: reloadSpy, configurable: true });
    try {
      const api = createWebWorkspaceApi(
        createSession({
          role: 'collaborator',
          workspaceId: 'ws-1',
          workspaceName: 'wayzao',
          token: 'sh-1',
        }),
      );
      const manifest = await api.store.load('__workspaces__');
      expect(manifest.ok).toBe(true);
      expect(manifest.data).toEqual({
        workspaces: [
          { id: 'ws-1', name: 'wayzao' },
          { id: 'ws-2', name: 'Design Review' },
        ],
        folders: [],
        activeId: 'ws-1',
      });

      await api.store.save('__workspaces__', { activeId: 'ws-2' } as never);
      expect(reloadSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(window.localStorage.getItem('pulse.webHost.auth.v1') ?? '{}')).toEqual({
        endpoint: 'https://vps2.example.test',
        token: 'sh-2',
        senderName: 'Jasper',
        workspaceName: 'Design Review',
      });
    } finally {
      Object.defineProperty(window.location, 'reload', { value: originalReload, configurable: true });
      window.localStorage.clear();
    }
  });

  it('keeps an admin sign-in reachable after a share join and switches only on selection', async () => {
    globalThis.fetch = vi.fn().mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            ok: true,
            result: { items: [{ workspaceId: 'ws-a' }, { workspaceId: '__workspaces__' }], nextCursor: undefined },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    ) as unknown as typeof fetch;
    const reloadSpy = vi.fn();
    const originalReload = window.location.reload;
    Object.defineProperty(window.location, 'reload', { value: reloadSpy, configurable: true });
    try {
      const admin = createWebWorkspaceApi(createSession({ endpoint: 'https://vps.example.test', token: 'admin-token' }));
      expect((await admin.store.load('__workspaces__')).data).toMatchObject({ activeId: 'ws-a' });

      // The user joins a share on another daemon; the page reloads into that sign-in.
      const share = createWebWorkspaceApi(
        createSession({
          endpoint: 'https://other.example.test',
          role: 'collaborator',
          token: 'sh-2',
          workspaceId: 'ws-2',
          workspaceName: 'Team',
        }),
      );
      const manifest = await share.store.load('__workspaces__');
      expect(manifest.data).toMatchObject({
        activeId: 'ws-2',
        workspaces: [
          { id: 'ws-2', name: 'Team' },
          { id: 'ws-a', name: 'ws-a' },
        ],
      });

      // A background read, such as a preview, must not swap the sign-in.
      expect((await share.store.load('ws-a')).ok).toBe(false);
      expect(reloadSpy).not.toHaveBeenCalled();

      await share.store.save('__workspaces__', { activeId: 'ws-a' } as never);
      expect(reloadSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(window.localStorage.getItem('pulse.webHost.auth.v1') ?? '{}')).toMatchObject({
        endpoint: 'https://vps.example.test',
        token: 'admin-token',
      });
    } finally {
      Object.defineProperty(window.location, 'reload', { value: originalReload, configurable: true });
      window.localStorage.clear();
    }
  });

  it('keeps a workspace an admin creates on Web listed under its name before its first save', async () => {
    globalThis.fetch = vi.fn().mockImplementation(
      async () =>
        new Response(JSON.stringify({ ok: true, result: { items: [{ workspaceId: 'ws-a' }], nextCursor: undefined } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    ) as unknown as typeof fetch;
    try {
      const api = createWebWorkspaceApi(createSession({ endpoint: 'https://vps.example.test', token: 'admin-token' }));
      await api.store.load('__workspaces__');

      await api.store.save('__workspaces__', {
        workspaces: [
          { id: 'ws-a', name: 'wayzao' },
          { id: 'ws-new', name: 'Roadmap' },
        ],
        activeId: 'ws-new',
      } as never);

      expect((await api.store.load('__workspaces__')).data).toMatchObject({
        activeId: 'ws-new',
        workspaces: [
          { id: 'ws-a', name: 'wayzao' },
          { id: 'ws-new', name: 'Roadmap' },
        ],
      });
    } finally {
      window.localStorage.clear();
    }
  });

  it('uploads images via PUT /v1/files, resolves toFileUrl over HTTP, and blocks viewer uploads', async () => {
    const { setWebFileUrlResolver, toFileUrl } = await import('../../utils/fileUrl');
    const calls: Array<{ url: string; method: string }> = [];
    globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method ?? 'GET' });
      return new Response(JSON.stringify({ ok: true, version: 'v1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    try {
      const api = createWebWorkspaceApi(
        createSession({ endpoint: 'https://vps.example.test', token: 'tok-img', workspaceId: 'ws-img' }),
      );
      const saved = await api.file.saveImage('ws-img', 'aGVsbG8=', 'png');
      expect(saved.ok).toBe(true);
      expect(saved.filePath).toMatch(/^pulse-remote:\/\/\/ws-img\/assets\/img-.*\.png$/);
      expect(calls[0]?.method).toBe('PUT');
      expect(calls[0]?.url).toContain('/v1/files?uri=');

      const resolved = toFileUrl(saved.filePath!);
      expect(resolved).toContain('https://vps.example.test/v1/files?');
      expect(resolved).toContain('raw=1');
      expect(resolved).toContain('token=tok-img');

      const preview = await api.file.getImagePreview(saved.filePath!);
      expect(preview).toMatchObject({ ok: true, preview: { path: saved.filePath, generated: false } });

      const viewerApi = createWebWorkspaceApi(
        createSession({ endpoint: 'https://vps.example.test', token: 'tok-v', role: 'viewer', workspaceId: 'ws-img' }),
      );
      expect((await viewerApi.file.saveImage('ws-img', 'aGVsbG8=', 'png')).ok).toBe(false);
    } finally {
      setWebFileUrlResolver(null);
      window.localStorage.clear();
    }
  });
});
