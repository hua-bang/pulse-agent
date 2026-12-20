import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConversationRuntimeService, type ConversationStoreAdapter } from './conversation-service';
import type { CanvasAgentMessage, CanvasAgentSession } from '../types';
import { conversationKey } from '../../../shared/conversation-runtime';

/**
 * Service-level proof of the conversation-runtime path: the workspace's shared
 * agent stays one engine; each conversation key owns an independent runtime.
 * Two conversations in one workspace run in PARALLEL, abort is per-conversation,
 * and a second turn against the SAME conversation is serialized.
 */

const traceEvents = vi.hoisted(() => [] as import('../../../shared/agent-observability').AgentTraceEvent[]);
vi.mock('../../../plugins/main', () => ({ publishAgentTraceEvent: (event: import('../../../shared/agent-observability').AgentTraceEvent) => traceEvents.push(event) }));

const sessions = new Map<string, CanvasAgentSession>();

const makeSession = (id: string, messages: CanvasAgentMessage[]): CanvasAgentSession => ({
  sessionId: id,
  workspaceId: 'ws-a',
  scope: { kind: 'workspace', workspaceId: 'ws-a' },
  startedAt: new Date().toISOString(),
  messages,
});

const mockAgent = vi.hoisted(() => {
  const agent = {
    initialize: vi.fn(async () => undefined),
    chat: vi.fn(async (message: string, ..._args: any[]): Promise<{
      response: string;
      sessionChanged?: { activeSessionId: string | null; error: string };
    }> => ({ response: `echo:${message}` })),
    readSessionById: vi.fn(async (id: string) => sessions.get(id) ?? null),
    replaceSessionMessagesById: vi.fn(async () => undefined),
    getCurrentSessionId: vi.fn(() => 'session-a'),
  };
  return { agent };
});

vi.mock('../canvas-agent', () => ({
  CanvasAgent: vi.fn().mockImplementation(() => mockAgent.agent),
}));

const scope = { kind: 'workspace', workspaceId: 'ws-a' } as const;

/** In-memory store adapter so the service's persistence is observable. */
function makeStoreAdapter(): ConversationStoreAdapter & { writes: Array<[string, CanvasAgentMessage[]]> } {
  const writes: Array<[string, CanvasAgentMessage[]]> = [];
  const stored = new Map<string, CanvasAgentMessage[]>();
  for (const [id, session] of sessions) stored.set(id, [...session.messages]);
  return {
    writes,
    create: async (sessionId, messages) => {
      if (stored.has(sessionId)) throw new Error('Session already exists');
      stored.set(sessionId, [...messages]);
    },
    loadMessages: async (sessionId) => stored.get(sessionId) ?? null,
    persist: async (sessionId, messages) => {
      if (!stored.has(sessionId)) throw new Error('Session not found');
      stored.set(sessionId, [...messages]);
      writes.push([sessionId, [...messages]]);
    },
  };
}

beforeEach(() => {
  traceEvents.length = 0;
  sessions.clear();
  sessions.set('session-a', makeSession('session-a', []));
  sessions.set('session-b', makeSession('session-b', []));
  mockAgent.agent.chat.mockClear();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('ConversationRuntimeService.chat', () => {
  it('rejects cached runtime reuse and queued turns when the workspace becomes trashed', async () => {
    let trashed = false;
    const assertVisible = async () => { if (trashed) throw new Error('Workspace is in the trash'); };
    const service = new ConversationRuntimeService(
      () => mockAgent.agent as never, () => makeStoreAdapter(), undefined, undefined, assertVisible,
    );
    expect((await service.chat(scope, 'session-a', 'first')).ok).toBe(true);
    trashed = true;
    const reused = await service.chat(scope, 'session-a', 'cached');
    expect(reused).toMatchObject({ ok: false, error: 'Workspace is in the trash' });
    expect(mockAgent.agent.chat).toHaveBeenCalledTimes(1);

    trashed = false;
    let started!: () => void;
    let finish!: () => void;
    const modelStarted = new Promise<void>(resolve => { started = resolve; });
    const modelFinish = new Promise<void>(resolve => { finish = resolve; });
    mockAgent.agent.chat.mockImplementationOnce(async () => { started(); await modelFinish; return { response: 'done' }; });
    const first = service.chat(scope, 'session-a', 'running');
    await modelStarted;
    const queued = service.chat(scope, 'session-a', 'queued');
    trashed = true;
    finish();
    await first;
    expect(await queued).toMatchObject({ ok: false, error: 'Workspace is in the trash' });
    expect(mockAgent.agent.chat).toHaveBeenCalledTimes(2);
    service.disposeAll();
  });

  it('requires explicit provisioning instead of recreating a missing session during chat', async () => {
    const adapter = makeStoreAdapter();
    const service = new ConversationRuntimeService(() => mockAgent.agent as never, () => adapter);
    const result = await service.chat(scope, 'deleted-session', 'late message');
    expect(result).toMatchObject({ ok: false, error: 'Session not found' });
    expect(mockAgent.agent.chat).not.toHaveBeenCalled();
    expect(await service.hasSession(scope, 'deleted-session')).toBe(false);
  });

  it('holds a per-turn lease through persistence and queues instead of rejecting the next turn', async () => {
    let leased = false;
    const leaseStates: boolean[] = [];
    const adapter = makeStoreAdapter();
    const persist = adapter.persist;
    adapter.persist = async (id, messages) => {
      leaseStates.push(leased);
      await persist(id, messages);
    };
    const service = new ConversationRuntimeService(
      () => mockAgent.agent as never,
      () => adapter,
      async (_scope, _id, operation) => {
        if (leased) return null;
        leased = true;
        try { return await operation(); } finally { leased = false; }
      },
    );
    const results = await Promise.all([
      service.chat(scope, 'session-a', 'first'),
      service.chat(scope, 'session-a', 'second'),
    ]);
    expect(results.every(result => result.ok)).toBe(true);
    expect(leaseStates).toEqual([true, true, true, true]);
    expect(leased).toBe(false);
  });

  it('provisions and copies durable sessions without touching the UI current pointer', async () => {
    const stored = new Map<string, CanvasAgentMessage[]>();
    const service = new ConversationRuntimeService(
      () => mockAgent.agent as never,
      () => ({
        loadMessages: async id => stored.get(id) ?? null,
        create: async (id, messages) => { stored.set(id, [...messages]); },
        persist: async (id, messages) => { stored.set(id, [...messages]); },
      }),
    );
    const created = await service.provisionSession(scope, [
      { role: 'user', content: 'history', timestamp: 1 },
    ]);
    expect(created.ok).toBe(true);
    expect(created.sessionId).toBeTruthy();
    expect(await service.hasSession(scope, created.sessionId!)).toBe(true);
    expect(await service.hasSession(scope, 'missing')).toBe(false);
    const copied = await service.copySessionToScope(scope, created.sessionId!, scope);
    expect(copied).toMatchObject({ ok: true, messageCount: 1 });
    expect(copied.sessionId).not.toBe(created.sessionId);
    expect(stored.get(copied.sessionId!)).toEqual([{ role: 'user', content: 'history', timestamp: 1 }]);
    expect(mockAgent.agent.getCurrentSessionId).not.toHaveBeenCalled();
    expect(mockAgent.agent.chat).not.toHaveBeenCalled();
  });

  it('reports provisioning and source-copy failures rather than a usable session id', async () => {
    const service = new ConversationRuntimeService(
      () => mockAgent.agent as never,
      () => ({
        loadMessages: async () => null,
        create: async () => { throw new Error('disk full'); },
        persist: async () => { throw new Error('disk full'); },
      }),
    );
    expect(await service.provisionSession(scope)).toEqual({ ok: false, error: 'disk full' });
    expect(await service.copySessionToScope(scope, 'missing', scope)).toEqual({
      ok: false, error: 'Source session not found',
    });
  });

  it('activates a cold scope before opening its first conversation', async () => {
    let activeAgent: typeof mockAgent.agent | undefined;
    const activateScope = vi.fn(async () => {
      activeAgent = mockAgent.agent;
    });
    const service = new ConversationRuntimeService(
      () => activeAgent as never,
      () => makeStoreAdapter(),
      undefined,
      activateScope,
    );

    const result = await service.chat(scope, 'session-a', 'hello');

    expect(result).toMatchObject({ ok: true, response: 'echo:hello' });
    expect(activateScope).toHaveBeenCalledWith(scope);
    expect(mockAgent.agent.chat).toHaveBeenCalledTimes(1);
  });

  it('coalesces cold activation and registry creation for concurrent conversations', async () => {
    let activeAgent: typeof mockAgent.agent | undefined;
    const activateScope = vi.fn(async () => {
      activeAgent = mockAgent.agent;
    });
    const createAdapter = vi.fn(() => makeStoreAdapter());
    const service = new ConversationRuntimeService(
      () => activeAgent as never,
      createAdapter,
      undefined,
      activateScope,
    );

    const [first, second] = await Promise.all([
      service.chat(scope, 'session-a', 'first'),
      service.chat(scope, 'session-b', 'second'),
    ]);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(activateScope).toHaveBeenCalledTimes(1);
    expect(createAdapter).toHaveBeenCalledTimes(1);
  });

  it('runs two conversations in one workspace in parallel (independent runtimes)', async () => {
    const service = new ConversationRuntimeService(
      () => mockAgent.agent as never,
      () => makeStoreAdapter(),
    );

    let releaseA!: () => void;
    let releaseB!: () => void;
    const gateA = new Promise<void>(r => { releaseA = r; });
    const gateB = new Promise<void>(r => { releaseB = r; });
    mockAgent.agent.chat.mockImplementation(async (message: string) => {
      if (message === 'A') await gateA;
      if (message === 'B') await gateB;
      return { response: `echo:${message}` };
    });

    const runA = service.chat(scope, 'session-a', 'A');
    const runB = service.chat(scope, 'session-b', 'B');

    await new Promise(r => setTimeout(r, 10));
    expect(mockAgent.agent.chat).toHaveBeenCalledTimes(2);

    releaseA();
    releaseB();

    const [resA, resB] = await Promise.all([runA, runB]);
    expect(resA.ok).toBe(true);
    expect(resB.ok).toBe(true);
  });

  it('isolates state between conversations (no cross-talk)', async () => {
    const adapter = makeStoreAdapter();
    const service = new ConversationRuntimeService(
      () => mockAgent.agent as never,
      () => adapter,
    );
    const keyA = conversationKey(scope, 'session-a');
    const keyB = conversationKey(scope, 'session-b');

    await service.chat(scope, 'session-a', 'hello-A');
    await service.chat(scope, 'session-b', 'hello-B');

    const writeA = adapter.writes.filter(([id]) => id === 'session-a').at(-1);
    const writeB = adapter.writes.filter(([id]) => id === 'session-b').at(-1);
    expect(writeA?.[1].map(m => m.content)).toEqual(['hello-A', 'echo:hello-A']);
    expect(writeB?.[1].map(m => m.content)).toEqual(['hello-B', 'echo:hello-B']);
    expect(keyA.sessionId).not.toBe(keyB.sessionId);
  });

  it('serializes a second turn against the same conversation (queue, not interleave)', async () => {
    const service = new ConversationRuntimeService(
      () => mockAgent.agent as never,
      () => makeStoreAdapter(),
    );
    let resolveFirst!: () => void;
    const gate = new Promise<void>(r => { resolveFirst = r; });
    let first = true;
    mockAgent.agent.chat.mockImplementation(async (message: string) => {
      if (first) {
        first = false;
        await gate;
      }
      return { response: `echo:${message}` };
    });

    const run1 = service.chat(scope, 'session-a', 'first');
    const run2 = service.chat(scope, 'session-a', 'second');

    await new Promise(r => setTimeout(r, 10));
    expect(mockAgent.agent.chat).toHaveBeenCalledTimes(1);

    resolveFirst();
    const [res1, res2] = await Promise.all([run1, run2]);
    expect(res1.ok).toBe(true);
    expect(res2.ok).toBe(true);
    expect(mockAgent.agent.chat).toHaveBeenCalledTimes(2);
    expect(res2.response).toBe('echo:second');
  });

  it('streams text deltas to the caller while running', async () => {
    const service = new ConversationRuntimeService(
      () => mockAgent.agent as never,
      () => makeStoreAdapter(),
    );
    const deltas: string[] = [];
    mockAgent.agent.chat.mockImplementation(async (_message: string, onText?: (d: string) => void) => {
      onText?.('hel');
      onText?.('lo');
      return { response: 'hello' };
    });

    const result = await service.chat(scope, 'session-a', 'hi', {
      onText: (d) => deltas.push(d),
    });
    expect(result.ok).toBe(true);
    expect(deltas).toEqual(['hel', 'lo']);
  });

  it('forwards turn context, attachments, mentions, and role progress to the engine', async () => {
    const service = new ConversationRuntimeService(
      () => mockAgent.agent as never,
      () => makeStoreAdapter(),
    );
    const roleStarts: unknown[] = [];
    const roleEnds: unknown[] = [];
    const startEvent = { index: 0, total: 1, speakerRole: null, queue: [null] };
    const endEvent = { index: 0, total: 1, response: 'done', speakerRole: null };
    mockAgent.agent.chat.mockImplementationOnce(async (message: string, ...args: unknown[]) => {
      (args[10] as (event: unknown) => void)(startEvent);
      (args[11] as (event: unknown) => void)(endEvent);
      return { response: `echo:${message}` };
    });

    const attachment = { id: 'image-1', path: '/tmp/image.png', mimeType: 'image/png' };
    const requestContext = { executionMode: 'ask' as const, quickAction: 'review' };
    const result = await service.chat(scope, 'session-a', 'hello', {
      onRoleTurnStart: event => roleStarts.push(event),
      onRoleTurnEnd: event => roleEnds.push(event),
    }, {
      mentionedWorkspaceIds: ['ws-b'],
      requestContext,
      attachments: [attachment],
    });

    expect(result.ok).toBe(true);
    const call = mockAgent.agent.chat.mock.calls[0];
    expect(call[4]).toEqual(['ws-b']);
    expect(call[6]).toMatchObject({
      ...requestContext,
      expectedConversationSessionId: 'session-a',
    });
    expect(call[7]).toEqual([attachment]);
    expect(roleStarts).toEqual([startEvent]);
    expect(roleEnds).toEqual([endEvent]);
  });

  it('returns a failed chat result when the engine turn throws', async () => {
    const service = new ConversationRuntimeService(
      () => mockAgent.agent as never,
      () => makeStoreAdapter(),
    );
    mockAgent.agent.chat.mockRejectedValueOnce(new Error('provider unavailable'));

    const result = await service.chat(scope, 'session-a', 'hello');

    expect(result).toMatchObject({
      ok: false,
      error: 'provider unavailable',
    });
  });

  it('preserves a changed-session failure from the engine', async () => {
    const service = new ConversationRuntimeService(
      () => mockAgent.agent as never,
      () => makeStoreAdapter(),
    );
    mockAgent.agent.chat.mockResolvedValueOnce({
      response: '',
      sessionChanged: {
        activeSessionId: 'session-b',
        error: 'Conversation changed while the turn was starting.',
      },
    });

    const result = await service.chat(scope, 'session-a', 'hello');

    expect(result).toMatchObject({
      ok: false,
      code: 'CHAT_SESSION_CHANGED',
      error: 'Conversation changed while the turn was starting.',
    });
  });

  it('returns a failed chat result when conversation persistence fails', async () => {
    const adapter = makeStoreAdapter();
    adapter.persist = vi.fn().mockRejectedValue(new Error('disk full'));
    const service = new ConversationRuntimeService(
      () => mockAgent.agent as never,
      () => adapter,
    );

    const result = await service.chat(scope, 'session-a', 'hello');

    expect(result).toMatchObject({
      ok: false,
      error: 'disk full',
    });
  });
});


describe('conversation timing', () => {
  it('correlates UI submission through the runner and completes after durable persistence', async () => {
    const adapter = makeStoreAdapter();
    let releaseSave!: () => void;
    const persist = adapter.persist;
    adapter.persist = async (id, messages) => {
      if (messages.some(message => message.role === 'assistant')) {
        await new Promise<void>(resolve => { releaseSave = resolve; });
      }
      await persist(id, messages);
    };
    const service = new ConversationRuntimeService(() => mockAgent.agent as never, () => adapter);
    const pending = service.chat(scope, 'session-a', 'hello', undefined, {
      trace: { runId: 'submission-1', submittedAt: Date.now() - 100 },
    });
    await vi.waitFor(() => expect(releaseSave).toBeTypeOf('function'));
    expect(traceEvents.some(event => event.type === 'run.completed')).toBe(false);
    expect(mockAgent.agent.chat.mock.calls.at(-1)?.[15]).toMatchObject({
      runId: 'submission-1', deferCompletion: true,
    });
    releaseSave();
    expect(await pending).toMatchObject({ ok: true, runId: 'submission-1' });
    expect(traceEvents.filter(event => event.type === 'run.completed')).toEqual([
      expect.objectContaining({ runId: 'submission-1', status: 'success' }),
    ]);
    expect(traceEvents).toContainEqual(expect.objectContaining({
      type: 'milestone', runId: 'submission-1', milestone: 'ui.request-dispatched',
    }));
    expect(traceEvents).toContainEqual(expect.objectContaining({ phase: 'canvas.persistence' }));
    service.disposeAll();
  });

  it('closes a trace when scope activation fails before the model starts', async () => {
    const service = new ConversationRuntimeService(() => undefined, () => makeStoreAdapter(),
      undefined, async () => { throw new Error('activation failed'); });
    expect(await service.chat(scope, 'session-a', 'hello')).toMatchObject({ ok: false });
    expect(traceEvents.filter(event => event.type === 'run.completed')).toEqual([
      expect.objectContaining({ status: 'error' }),
    ]);
  });
});

it('keeps a VPS clarification pending until the daemon accepts an answer', async () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
  const emit = (event: string, data: unknown) => controller.enqueue(
    new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
  );
  const answers: unknown[] = [];
  const service = new ConversationRuntimeService(
    () => mockAgent.agent as never, () => makeStoreAdapter(), undefined, undefined, undefined,
    async () => ({
      clientId: 'desktop',
      senderName: () => 'Me',
      resolveTarget: async () => ({
        endpoint: 'http://vps', token: 'test', remoteWorkspaceId: 'remote', workspaceId: 'ws-a', cwd: '/',
      }),
      fetchImpl: async (url, init) => {
        if (String(url).endsWith('/chat')) return new Response(stream);
        answers.push(JSON.parse(String(init?.body)));
        return Response.json({ ok: answers.length === 2 });
      },
    }),
  );
  const onClarificationResolved = vi.fn();
  const result = service.chat(scope, 'session-a', 'hello', { onClarificationResolved });
  emit('clarify_request', { id: 'q1', question: 'Continue?' });
  const pending = () => service.liveSnapshot(scope, 'session-a')?.clarification?.id;
  await vi.waitFor(() => expect(pending()).toBe('q1'));
  expect(service.answerClarification(scope, 'session-a', 'q1', 'yes')).toBe(false);
  expect(await service.answerRemoteClarification(scope, 'session-a', 'q1', 'yes')).toBe(false);
  expect(pending()).toBe('q1');
  expect(await service.answerRemoteClarification(scope, 'session-a', 'q1', 'yes')).toBe(true);
  expect(answers[1]).toMatchObject({ workspaceId: 'remote', sessionId: 'session-a', requestId: 'q1', answer: 'yes' });
  expect(pending()).toBeUndefined();
  emit('clarify_request', { id: 'q2', question: 'Again?' });
  emit('clarify_resolved', { id: 'q2' });
  await vi.waitFor(() => expect(onClarificationResolved).toHaveBeenCalledWith('q2'));
  expect(pending()).toBeUndefined();
  emit('complete', { ok: true });
  await result;
  service.disposeAll();
});

it('switches execution and persistence per turn in a previously opened conversation', async () => {
  const adapter = makeStoreAdapter();
  const bodies: Array<Record<string, unknown>> = [];
  mockAgent.agent.chat.mockResolvedValueOnce({ response: 'local answer' });
  const deps = {
    clientId: 'desktop',
    senderName: () => undefined,
    resolveTarget: async () => ({
      workspaceId: 'ws-a', remoteWorkspaceId: 'remote', endpoint: 'http://localhost', token: 'test',
    }),
    fetchImpl: async (_: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      if (new Headers(init?.headers).get('Accept') === 'application/json') {
        return Response.json({ ok: true, runId: body.runId });
      }
      return new Response('event: complete\ndata: {"ok":true,"response":"hosted"}\n\n');
    },
  };
  const service = new ConversationRuntimeService(
    () => mockAgent.agent as never, () => adapter, undefined, undefined, undefined,
    async (_, input) => input.requestContext?.plugins?.length ? null : deps,
  );
  const privateContext = { plugins: [{ id: 'plugin', name: 'Local' }] };
  try {
    expect(await service.chat(scope, 'session-a', 'one')).toMatchObject({ response: 'hosted' });
    expect(adapter.writes).toHaveLength(0);
    expect(await service.chat(scope, 'session-a', 'two', {}, { requestContext: privateContext }))
      .toMatchObject({ response: 'local answer' });
    expect(adapter.writes).toHaveLength(2);
    expect(await service.chat(scope, 'session-a', 'three')).toMatchObject({ response: 'hosted' });
    expect(await service.enqueue(scope, 'session-a', {
      message: 'four', trace: { runId: 'next', submittedAt: 1 },
    })).toEqual({ ok: true, runId: 'next' });
    expect(await service.enqueue(scope, 'session-a', { message: 'private', requestContext: privateContext }))
      .toMatchObject({ fallback: true });
    expect(adapter.writes).toHaveLength(2);
    expect(bodies.map(body => body.message)).toEqual(['one', 'three', 'four']);
    expect(mockAgent.agent.chat).toHaveBeenCalledTimes(1);
  } finally {
    service.disposeAll();
  }
});
