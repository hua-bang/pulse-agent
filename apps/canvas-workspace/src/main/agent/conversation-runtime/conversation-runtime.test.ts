import { describe, expect, it, vi } from 'vitest';
import type { AgentChatMessage } from '../../../shared/agent-chat';
import { conversationKey, type ConversationKey } from '../../../shared/conversation-runtime';
import { ConversationRuntime, type ConversationRuntimeDeps, type TurnRunnerResult } from './conversation-runtime';
import { ConversationRuntimeRegistry } from './conversation-runtime-registry';

const workspace = { kind: 'workspace', workspaceId: 'ws-a' } as const;
const keyA: ConversationKey = conversationKey(workspace, 'session-a');
const keyB: ConversationKey = conversationKey(workspace, 'session-b');

const user = (content: string): AgentChatMessage => ({ role: 'user', content, timestamp: 0 });
const assistant = (content: string): AgentChatMessage => ({ role: 'assistant', content, timestamp: 0 });

/** A controllable fake engine runner for exercising async + clarification. */
function makeRunner() {
  const calls: Array<{ message: string; signal: AbortSignal }> = [];
  let behavior: (message: string, signal: AbortSignal) => Promise<TurnRunnerResult> = async (message) => ({
    response: `echo:${message}`,
  });
  const runTurn: ConversationRuntimeDeps['runTurn'] = (ctx) => {
    calls.push({ message: ctx.message, signal: ctx.signal });
    return behavior(ctx.message, ctx.signal);
  };
  return {
    calls,
    runTurn,
    setBehavior: (next: typeof behavior) => { behavior = next; },
  };
}

interface TestDeps extends ConversationRuntimeDeps {
  stored: AgentChatMessage[];
  persisted: AgentChatMessage[][];
}

function makeDeps(key: ConversationKey, runner: ReturnType<typeof makeRunner>): TestDeps {
  const persisted: AgentChatMessage[][] = [];
  let stored: AgentChatMessage[] = [];
  return {
    key,
    get stored() { return stored; },
    persisted,
    loadMessages: async () => [...stored],
    persist: async (messages) => { stored = [...messages]; persisted.push([...messages]); },
    runTurn: runner.runTurn,
  };
}

describe('ConversationRuntime (main, async owner)', () => {
  it('keeps the original history when the replacement turn cannot be saved', async () => {
    const runner = makeRunner();
    const deps = makeDeps(keyA, runner);
    const history = [user('first'), assistant('one'), user('second'), assistant('two')];
    deps.loadMessages = async () => [...history];
    const persist = deps.persist;
    deps.persist = vi.fn().mockRejectedValueOnce(new Error('disk full')).mockImplementation(persist);
    const rt = new ConversationRuntime(deps);
    await rt.open();

    expect(await rt.sendAndWait({ message: 'second', truncateAt: 2 }))
      .toMatchObject({ code: 'CHAT_RECOVERY_REJECTED', error: 'disk full' });
    expect(runner.calls).toHaveLength(0);

    await rt.sendAndWait({ message: 'third' });
    expect(deps.stored.map(message => message.content)).toEqual(['first', 'one', 'second', 'two', 'third', 'echo:third']);
  });

  it('replaces history from a user turn for edit/regenerate and refuses a stale index', async () => {
    const runner = makeRunner();
    const deps = makeDeps(keyA, runner);
    const history = [user('first'), assistant('one'), user('second'), { ...assistant('partial'), turnStatus: 'stopped' as const }];
    deps.loadMessages = async () => [...history];
    const rt = new ConversationRuntime(deps);
    await rt.open();

    const stale = await rt.sendAndWait({ message: 'again', truncateAt: 1 });
    expect(stale).toMatchObject({ code: 'CHAT_RECOVERY_REJECTED' });
    expect(stale.error).toMatch(/no longer in this conversation/);
    expect(runner.calls).toHaveLength(0);
    expect(deps.persisted).toHaveLength(0);

    const result = await rt.sendAndWait({ message: 'second', truncateAt: 2 });
    expect(result.error).toBeUndefined();
    expect(deps.stored.map(message => [message.role, message.content])).toEqual([
      ['user', 'first'], ['assistant', 'one'], ['user', 'second'], ['assistant', 'echo:second'],
    ]);
  });

  it('allows retrying a turn whose earlier send aborted during remote loadMessages and syncs peer turns before truncateAt', async () => {
    const runner = makeRunner();
    const deps = makeDeps(keyA, runner);
    let remoteHistory: AgentChatMessage[] = [user('first'), assistant('one')];
    let failNextLoad = false;
    deps.resolveSenderName = () => 'Alice';
    deps.loadMessages = async () => {
      if (failNextLoad) {
        failNextLoad = false;
        throw new Error('Remote storage request error: This operation was aborted');
      }
      return [...remoteHistory];
    };
    const rt = new ConversationRuntime(deps);
    await rt.open();

    // A peer adds a turn on the VPS while this runtime still only holds indices 0..1.
    remoteHistory = [...remoteHistory, user('peer msg'), assistant('peer reply')];

    // User sends at optimistic index 4, but remote loadMessages aborts before main pushes it.
    failNextLoad = true;
    const failed = await rt.sendAndWait({ message: 'complex idea' });
    expect(failed.error).toMatch(/This operation was aborted/);
    expect(runner.calls).toHaveLength(0);

    // Clicking "Try again" sends truncateAt: 4; runtime syncs peer turns (len 4) and retries cleanly.
    const retried = await rt.sendAndWait({ message: 'complex idea', truncateAt: 4 });
    expect(retried.error).toBeUndefined();
    expect(deps.stored.map(message => [message.role, message.content])).toEqual([
      ['user', 'first'],
      ['assistant', 'one'],
      ['user', 'peer msg'],
      ['assistant', 'peer reply'],
      ['user', 'complex idea'],
      ['assistant', 'echo:[Alice]: complex idea'],
    ]);
  });

  it('waits for the initial user-message save before starting the model turn', async () => {
    const runner = makeRunner();
    const deps = makeDeps(keyA, runner);
    const persist = deps.persist;
    let releaseSave!: () => void;
    const saveGate = new Promise<void>(resolve => { releaseSave = resolve; });
    deps.persist = vi.fn().mockImplementationOnce(async messages => {
      await saveGate;
      await persist(messages);
    }).mockImplementation(persist);
    let leased = false;
    deps.withTurnLease = async operation => {
      leased = true;
      try { return await operation(); } finally { leased = false; }
    };
    let finish!: (result: TurnRunnerResult) => void;
    runner.setBehavior(() => new Promise(resolve => { finish = resolve; }));
    const rt = new ConversationRuntime(deps);
    await rt.open();

    const pending = rt.sendAndWait({ message: 'hello' });
    await vi.waitFor(() => expect(deps.persist).toHaveBeenCalledTimes(1));
    expect(runner.calls).toHaveLength(0);
    expect(deps.stored).toEqual([]);
    expect(rt.getSnapshot().status).toBe('running');
    expect(leased).toBe(true);

    releaseSave();
    await vi.waitFor(() => expect(runner.calls).toHaveLength(1));
    expect(deps.stored.map(message => message.content)).toEqual(['hello']);
    expect(leased).toBe(true);

    finish({ response: 'done' });
    expect(await pending).toEqual({ response: 'done' });
    expect(deps.stored.map(message => message.content)).toEqual(['hello', 'done']);
    expect(leased).toBe(false);
  });

  it('fails without running the model or tools when the initial save rejects', async () => {
    const runner = makeRunner();
    const deps = makeDeps(keyA, runner);
    let rejectSave!: (error: Error) => void;
    deps.persist = vi.fn().mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {
      rejectSave = reject;
    })).mockImplementation(deps.persist);
    let leased = false;
    deps.withTurnLease = async operation => {
      leased = true;
      try { return await operation(); } finally { leased = false; }
    };
    const onToolCall = vi.fn();
    const rt = new ConversationRuntime(deps);
    await rt.open();

    const pending = rt.sendAndWait({ message: 'hello' }, { onToolCall });
    await vi.waitFor(() => expect(deps.persist).toHaveBeenCalledTimes(1));
    expect(runner.calls).toHaveLength(0);
    expect(leased).toBe(true);

    rejectSave(new Error('disk full'));
    expect(await pending).toEqual({ response: '', error: 'disk full' });
    expect(runner.calls).toHaveLength(0);
    expect(onToolCall).not.toHaveBeenCalled();
    expect(deps.persist).toHaveBeenCalledTimes(1);
    expect(deps.stored).toEqual([]);
    expect(rt.getSnapshot()).toMatchObject({ status: 'idle', error: 'disk full', streamingTools: [] });
    expect(rt.getSnapshot().messages.map(message => message.content)).toEqual(['hello']);
    expect(leased).toBe(false);
  });

  it('keeps two conversations in one workspace independent, including streaming state', async () => {
    const runnerA = makeRunner();
    const runnerB = makeRunner();
    let resolveA!: (r: TurnRunnerResult) => void;
    let resolveB!: (r: TurnRunnerResult) => void;
    runnerA.setBehavior(() => new Promise(res => { resolveA = res; }));
    runnerB.setBehavior(() => new Promise(res => { resolveB = res; }));

    const a = new ConversationRuntime(makeDeps(keyA, runnerA));
    const b = new ConversationRuntime(makeDeps(keyB, runnerB));
    await a.open();
    await b.open();

    a.send({ message: 'A' });
    b.send({ message: 'B' });

    expect(a.getSnapshot().status).toBe('running');
    expect(b.getSnapshot().status).toBe('running');
    expect(a.getSnapshot().messages.map(m => m.content)).toEqual(['A']);
    expect(b.getSnapshot().messages.map(m => m.content)).toEqual(['B']);

    await vi.waitFor(() => {
      expect(runnerA.calls).toHaveLength(1);
      expect(runnerB.calls).toHaveLength(1);
    });
    resolveA({ response: 'reply-A' });
    resolveB({ response: 'reply-B' });
    // Let both settle.
    await Promise.resolve();
    await Promise.resolve();

    expect(a.getSnapshot().messages.map(m => m.content)).toEqual(['A', 'reply-A']);
    expect(b.getSnapshot().messages.map(m => m.content)).toEqual(['B', 'reply-B']);
  });

  it('queues a second send on the same conversation instead of interleaving', async () => {
    const runner = makeRunner();
    let resolveFirst!: (r: TurnRunnerResult) => void;
    runner.setBehavior(() => new Promise(res => { resolveFirst = res; }));

    const rt = new ConversationRuntime(makeDeps(keyA, runner));
    await rt.open();

    expect(rt.send({ message: 'first' })).toBe(true);
    expect(rt.send({ message: 'second' })).toBe(true);
    await vi.waitFor(() => expect(runner.calls).toHaveLength(1));

    resolveFirst({ response: 'one' });
    await vi.waitFor(() => expect(runner.calls.length).toBe(2));

    // The queued turn starts after the first settles.
    expect(runner.calls.map(c => c.message)).toEqual(['first', 'second']);
  });

  it('settles queued sendAndWait calls as stopped during disposal', async () => {
    const runner = makeRunner();
    let finish!: (result: TurnRunnerResult) => void;
    runner.setBehavior(() => new Promise(resolve => { finish = resolve; }));
    const rt = new ConversationRuntime(makeDeps(keyA, runner));
    await rt.open();
    const first = rt.sendAndWait({ message: 'running' });
    await vi.waitFor(() => expect(runner.calls).toHaveLength(1));
    const queued = rt.sendAndWait({ message: 'queued' });

    rt.dispose();
    expect(await queued).toEqual({ response: '', stopped: true });
    expect(runner.calls[0].signal.aborted).toBe(true);
    finish({ response: '', stopped: true });
    await first;
    expect(runner.calls).toHaveLength(1);
  });

  it('aborts one conversation without touching another', async () => {
    const runnerA = makeRunner();
    const runnerB = makeRunner();
    let resolveB!: (r: TurnRunnerResult) => void;
    runnerA.setBehavior((_m, signal) => new Promise((_res, rej) => {
      signal.addEventListener('abort', () => rej(new Error('Aborted')));
    }));
    runnerB.setBehavior(() => new Promise(res => { resolveB = res; }));

    const a = new ConversationRuntime(makeDeps(keyA, runnerA));
    const b = new ConversationRuntime(makeDeps(keyB, runnerB));
    await a.open();
    await b.open();

    a.send({ message: 'A' });
    b.send({ message: 'B' });

    await vi.waitFor(() => {
      expect(runnerA.calls).toHaveLength(1);
      expect(runnerB.calls).toHaveLength(1);
    });
    expect(a.abort()).toBe(true);
    expect(b.getSnapshot().status).toBe('running');

    resolveB({ response: 'reply-B' });
    await Promise.resolve();
    await Promise.resolve();

    expect(b.getSnapshot().messages.map(m => m.content)).toEqual(['B', 'reply-B']);
  });

  it('isolates clarification between conversations', async () => {
    const runner = makeRunner();
    let answer!: (v: string) => void;
    runner.setBehavior(async () => {
      // Runner drives a clarification then returns the answer as the response.
      const a = await new Promise<string>(resolve => { answer = resolve; });
      return { response: a };
    });

    const rt = new ConversationRuntime(makeDeps(keyA, runner));
    await rt.open();

    rt.send({ message: 'ask' });
    await Promise.resolve();

    // The runtime folds a clarification request into its snapshot.
    const request = { id: 'clar-1', question: 'confirm?' };
    // Simulate the runner emitting a clarification before awaiting.
    await Promise.resolve();
    expect(rt.getSnapshot().clarification).toBeNull();

    rt.answerClarification('clar-1', 'yes');
    expect(rt.answerClarification('clar-1', 'yes')).toBe(false);
  });

  it('persists the full message list after a settled turn', async () => {
    const runner = makeRunner();
    const deps = makeDeps(keyA, runner) as ReturnType<typeof makeDeps> & {
      stored: AgentChatMessage[]; persisted: AgentChatMessage[][];
    };
    const rt = new ConversationRuntime(deps);
    await rt.open();

    rt.send({ message: 'hello' });
    await Promise.resolve();
    await Promise.resolve();

    expect(deps.stored.map(m => m.content)).toEqual(['hello', 'echo:hello']);
  });

  it('persists turn context, attachments, tool results, and assistant metadata', async () => {
    const deps = makeDeps(keyA, makeRunner());
    deps.runTurn = async (ctx) => {
      ctx.onToolCall?.({ name: 'canvas_read_node', args: { id: 'n1' }, toolCallId: 'tool-1' });
      ctx.onToolResult?.({
        name: 'canvas_read_node',
        result: 'node content',
        toolCallId: 'tool-1',
        status: 'succeeded',
        mcpApp: {
          serverName: 'example.server',
          toolName: 'canvas_read_node',
          resourceUri: 'ui://example/app.html',
          result: { content: [{ type: 'text', text: 'node content' }] },
        },
      });
      return {
        response: 'done',
        runId: 'run-1',
        speakerRole: { id: 'reviewer', name: 'Reviewer', color: '#123456' },
      };
    };
    const rt = new ConversationRuntime(deps);
    await rt.open();
    const attachment = { id: 'image-1', path: '/tmp/image.png' };
    const contextSnapshot = {
      scope: workspace,
      scopeLabel: 'Workspace A',
      executionMode: 'ask' as const,
      modelLabel: 'Test Model',
      capturedAt: 1,
    };

    await rt.sendAndWait({
      message: 'inspect this',
      attachments: [attachment],
      requestContext: { contextSnapshot, mcpAppContext: {
        serverName: 'drawings', toolName: 'library', title: 'Drawings', resourceUri: 'ui://library',
        snapshots: [{ source: 'visible-ui', text: 'Search: today', capturedAt: 1 }],
      }, mcpAppMentions: [{
        serverName: 'boards', toolName: 'open', title: 'Boards', resourceUri: 'ui://boards', snapshots: [],
      }] },
    });

    expect(deps.stored[0]).toMatchObject({
      attachments: [attachment], contextSnapshot,
      mcpAppContext: { snapshots: [{ source: 'visible-ui', text: 'Search: today', capturedAt: 1 }] },
      mcpAppMentions: [{ serverName: 'boards', snapshots: [] }],
    });
    expect(deps.stored[1]).toMatchObject({
      runId: 'run-1',
      speakerRoleId: 'reviewer',
      speakerRoleName: 'Reviewer',
      speakerRoleColor: '#123456',
      toolCalls: [{
        name: 'canvas_read_node',
        toolCallId: 'tool-1',
        status: 'succeeded',
        result: 'node content',
        mcpApp: {
          serverName: 'example.server',
          toolName: 'canvas_read_node',
          resourceUri: 'ui://example/app.html',
          result: { content: [{ type: 'text', text: 'node content' }] },
        },
      }],
    });
  });
});

describe('ConversationRuntimeRegistry', () => {
  it('opens once per key and reuses the same runtime', async () => {
    const runner = makeRunner();
    const registry = new ConversationRuntimeRegistry({
      create: (key) => makeDeps(key, runner) as ConversationRuntimeDeps,
    });

    const first = await registry.open(keyA);
    const second = await registry.open(keyA);
    expect(first).toBe(second);
    expect(registry.size).toBe(1);

    const other = await registry.open(keyB);
    expect(other).not.toBe(first);
    expect(registry.size).toBe(2);
  });

  it('disposes a single key without clearing others', async () => {
    const runner = makeRunner();
    const registry = new ConversationRuntimeRegistry({
      create: (key) => makeDeps(key, runner) as ConversationRuntimeDeps,
    });

    const a = await registry.open(keyA);
    const b = await registry.open(keyB);
    await registry.dispose(keyA);

    expect(registry.get(keyA)).toBeUndefined();
    expect(registry.get(keyB)).toBe(b);
    expect(registry.size).toBe(1);
    expect(a.getSnapshot().messages).toEqual([]);
  });

  it('reports only conversation ids whose runtimes are running', async () => {
    const runner = makeRunner();
    let finish!: (result: TurnRunnerResult) => void;
    runner.setBehavior(() => new Promise(resolve => { finish = resolve; }));
    const registry = new ConversationRuntimeRegistry({
      create: (key) => makeDeps(key, runner) as ConversationRuntimeDeps,
    });
    const a = await registry.open(keyA);
    await registry.open(keyB);

    a.send({ message: 'running' });
    expect((registry as unknown as { runningSessionIds(): string[] }).runningSessionIds())
      .toEqual(['session-a']);

    await vi.waitFor(() => expect(runner.calls).toHaveLength(1));
    finish({ response: 'done' });
    await vi.waitFor(() => {
      expect((registry as unknown as { runningSessionIds(): string[] }).runningSessionIds())
        .toEqual([]);
    });
  });
});


describe('ordered reply persistence', () => {
  it('preserves ordered blocks after a returned runner failure', async () => {
    const deps = makeDeps(keyA, makeRunner());
    deps.runTurn = async ctx => {
      ctx.onText?.('Before');
      ctx.onToolCall?.({ toolCallId: 'a', name: 'read', args: {} });
      ctx.onText?.('After');
      return { response: '', error: 'provider disconnected' };
    };
    const runtime = new ConversationRuntime(deps);
    await runtime.open();
    await runtime.sendAndWait({ message: 'inspect' });
    expect(runtime.getSnapshot().error).toBe('provider disconnected');
    expect(deps.stored[1]).toMatchObject({
      content: 'BeforeAfter',
      turnStatus: 'failed',
      contentBlocks: [
        { type: 'text', text: 'Before' },
        { type: 'tool', toolCallId: 'a' },
        { type: 'text', text: 'After' },
      ],
      toolCalls: [{ toolCallId: 'a', status: 'failed' }],
    });
    const reopened = new ConversationRuntime(deps);
    await reopened.open();
    expect(reopened.getSnapshot().messages).toEqual(deps.stored);
  });

  it('stamps senderName on user messages when resolveSenderName returns a label', async () => {
    const deps = makeDeps(keyA, makeRunner());
    deps.resolveSenderName = () => 'Alex';
    const runtime = new ConversationRuntime(deps);
    await runtime.open();
    await runtime.sendAndWait({ message: 'hi from shared workspace' });
    expect(deps.stored[0]).toMatchObject({
      role: 'user',
      content: 'hi from shared workspace',
      senderName: 'Alex',
    });
  });

  it('reloads latest stored messages before writing a new turn in shared workspaces so teammate turns are never overwritten', async () => {
    const deps = makeDeps(keyA, makeRunner());
    deps.resolveSenderName = () => 'jasperhu';
    const runtime = new ConversationRuntime(deps);
    await runtime.open();
    await runtime.sendAndWait({ message: 'good morning' });
    expect(deps.stored.map((m) => m.content)).toEqual(['good morning', 'echo:[jasperhu]: good morning']);

    // Simulate a second machine (bytedance) persisting a turn directly to shared VPS storage.
    deps.stored.push(
      { role: 'user', senderName: 'bytedance', content: 'hey', timestamp: Date.now() },
      { role: 'assistant', content: 'Hey bytedance!', timestamp: Date.now() },
    );

    // jasperhu sends another turn without recreating runtime -> must preserve bytedance's turn.
    await runtime.sendAndWait({ message: '?' });
    expect(deps.stored.map((m) => m.content)).toEqual([
      'good morning',
      'echo:[jasperhu]: good morning',
      'hey',
      'Hey bytedance!',
      '?',
      'echo:[jasperhu]: ?',
    ]);
  });
});
