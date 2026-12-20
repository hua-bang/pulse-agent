// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { conversationKey, type ConversationKey } from '../../../../../shared/conversation-runtime';
import { useConversationRuntimeStream } from './useConversationRuntimeStream';
import { I18nProvider } from '../../../i18n';
import {
  readConversationSnapshot,
  resetConversationStoreForTests,
  setConversationClarification,
  setConversationLoading,
  setConversationMessages,
} from './conversationStore';
import {
  readConversationCompletions,
  resetConversationCompletionStoreForTests,
} from './conversationCompletionStore';

const scope = { kind: 'workspace', workspaceId: 'ws-a' } as const;
const keyA: ConversationKey = conversationKey(scope, 'session-a');
const keyB: ConversationKey = conversationKey(scope, 'session-b');

let host: HTMLDivElement | null;
let root: Root | null = null;
let latest: ReturnType<typeof useConversationRuntimeStream> | null = null;

function Harness({ conversationKey: key }: { conversationKey?: ConversationKey }) {
  if (!key) return null;
  latest = useConversationRuntimeStream({ agentScope: scope, conversationKey: key });
  return null;
}

function mount(key?: ConversationKey): void {
  if (!host) throw new Error('host not initialized');
  const nextRoot = createRoot(host);
  root = nextRoot;
  act(() => {
    nextRoot.render(createElement(I18nProvider, null, createElement(Harness, { conversationKey: key })));
  });
}

function rerender(key?: ConversationKey): void {
  const activeRoot = root;
  if (!activeRoot) throw new Error('root not mounted');
  act(() => {
    activeRoot.render(createElement(I18nProvider, null, createElement(Harness, { conversationKey: key })));
  });
}

beforeEach(() => {
  resetConversationStoreForTests();
  resetConversationCompletionStoreForTests();
  host = document.createElement('div');
  document.body.appendChild(host);
  latest = null;
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  host?.remove();
  host = null;
  resetConversationStoreForTests();
  resetConversationCompletionStoreForTests();
  vi.restoreAllMocks();
});

describe('useConversationRuntimeStream (keyed mode)', () => {
  it('restores the thread when main rejects an edit/regenerate replacement', async () => {
    const history = [
      { role: 'user' as const, content: 'first', timestamp: 1 },
      { role: 'assistant' as const, content: 'one', timestamp: 2 },
      { role: 'user' as const, content: 'second', timestamp: 3 },
      { role: 'assistant' as const, content: 'two', timestamp: 4 },
    ];
    setConversationMessages(keyA, history);
    let complete: ((payload: unknown) => void) | undefined;
    const noop = () => () => undefined;
    const agent = {
      onTextDelta: noop, onToolCall: noop, onToolResult: noop, onToolInputStart: noop,
      onToolInputDelta: noop, onToolInputEnd: noop, onCompaction: noop, onClarifyRequest: noop,
      onRoleTurnStart: noop, onRoleTurnEnd: noop,
      onChatComplete: (_sessionId: string, callback: (payload: unknown) => void) => {
        complete = callback;
        return () => undefined;
      },
      conversationChat: vi.fn(async () => ({ ok: true, sessionId: keyA.sessionId })),
    };
    (window as unknown as { canvasWorkspace: unknown }).canvasWorkspace = { agent };
    mount(keyA);

    await act(async () => { await latest!.regenerateAssistantMessage(3); });
    expect(agent.conversationChat).toHaveBeenCalledWith(
      scope, keyA.sessionId, 'second', expect.anything(), expect.anything(), [], 2,
      { runId: expect.any(String), submittedAt: expect.any(Number) },
    );
    expect(readConversationSnapshot(keyA).messages.map(m => m.content)).toEqual(['first', 'one', 'second']);

    act(() => complete?.({ ok: false, code: 'CHAT_RECOVERY_REJECTED', error: 'gone' }));
    expect(readConversationSnapshot(keyA).messages).toEqual(history);
    expect(latest?.loading).toBe(false);
  });

  it('renders the store snapshot for the selected conversation (switch = selector)', () => {
    // A sibling surface wrote to conversation A's store.
    setConversationMessages(keyA, [{ role: 'user', content: 'A-message', timestamp: 0 }]);

    mount(keyA);
    expect(latest?.messages.map(m => m.content)).toEqual(['A-message']);

    // Switching to B (empty store) shows B's empty thread, not A's.
    rerender(keyB);
    expect(latest?.messages).toEqual([]);
  });

  it('keeps per-conversation state across switches without replay', () => {
    setConversationMessages(keyA, [{ role: 'user', content: 'A', timestamp: 0 }]);
    setConversationMessages(keyB, [{ role: 'user', content: 'B', timestamp: 0 }]);

    mount(keyA);
    expect(latest?.messages.map(m => m.content)).toEqual(['A']);

    rerender(keyB);
    expect(latest?.messages.map(m => m.content)).toEqual(['B']);

    // Switch back to A — same snapshot, no replay/rebuild needed.
    rerender(keyA);
    expect(latest?.messages.map(m => m.content)).toEqual(['A']);
  });

  it('keeps an opened tool section open while a later reply streams', () => {
    const toolReply = {
      role: 'assistant' as const,
      content: 'ran it',
      timestamp: 1,
      toolCalls: [{ id: 1, name: 'bash', args: {}, status: 'succeeded' as const }],
    };
    const thread = [{ role: 'user' as const, content: 'go', timestamp: 0 }, toolReply];
    setConversationMessages(keyA, thread);
    setConversationMessages(keyB, thread);

    mount(keyA);
    expect([...latest!.collapsedSections]).toEqual([1]);
    act(() => latest!.toggleSection(1));
    expect([...latest!.collapsedSections]).toEqual([]);

    // Each text batch replaces the messages array.
    act(() => setConversationMessages(keyA, [...thread, { role: 'assistant', content: 'stre', timestamp: 2 }]));
    act(() => setConversationMessages(keyA, [...thread, { role: 'assistant', content: 'streaming', timestamp: 2 }]));
    expect([...latest!.collapsedSections]).toEqual([]);

    // Another conversation starts from its own defaults.
    rerender(keyB);
    expect([...latest!.collapsedSections]).toEqual([1]);
  });

  it('surfaces per-conversation loading/clarification from the store', () => {
    setConversationMessages(keyA, [{ role: 'user', content: 'A', timestamp: 0 }]);
    setConversationMessages(keyB, [{ role: 'user', content: 'B', timestamp: 0 }]);
    setConversationLoading(keyA, true);
    setConversationClarification(keyA, { id: 'clar-1', question: 'confirm?' });

    mount(keyA);
    expect(latest?.loading).toBe(true);
    expect(latest?.pendingClarify?.id).toBe('clar-1');

    rerender(keyB);
    expect(latest?.loading).toBe(false);
    expect(latest?.pendingClarify).toBeNull();
  });

  it('releases every run listener after a completed turn', async () => {
    const callbacks = new Map<string, (payload: any) => void>();
    const unsubs: Array<ReturnType<typeof vi.fn>> = [];
    const listen = (name: string) => (_sessionId: string, callback: (payload: any) => void) => {
      callbacks.set(name, callback);
      const unsubscribe = vi.fn();
      unsubs.push(unsubscribe);
      return unsubscribe;
    };
    const agent = {
      onTextDelta: listen('text'),
      onToolCall: listen('tool-call'),
      onToolResult: listen('tool-result'),
      onToolInputStart: listen('tool-input-start'),
      onToolInputDelta: listen('tool-input-delta'),
      onToolInputEnd: listen('tool-input-end'),
      onCompaction: listen('compaction'),
      onClarifyRequest: listen('clarify'),
      onChatComplete: listen('complete'),
      onRoleTurnStart: listen('role-start'),
      onRoleTurnEnd: listen('role-end'),
      conversationChat: vi.fn(async () => {
        callbacks.get('complete')?.({ ok: true, response: 'done without a delta' });
        return { ok: true, sessionId: keyA.sessionId };
      }),
    };
    (window as unknown as { canvasWorkspace: unknown }).canvasWorkspace = { agent };
    mount(keyA);

    await act(async () => {
      expect(await latest?.sendMessage('hello')).toBe(true);
    });

    expect(unsubs).toHaveLength(11);
    expect(unsubs.every(unsubscribe => unsubscribe.mock.calls.length === 1)).toBe(true);
    expect(readConversationSnapshot(keyA).messages.at(-1)?.content)
      .toBe('done without a delta');
    expect(readConversationCompletions()[0]).toMatchObject({ key: keyA, status: 'done' });
  });

  it('keeps a failed turn in the thread instead of a conversation banner', async () => {
    const callbacks = new Map<string, (payload: any) => void>();
    const listen = (name: string) => (_sessionId: string, callback: (payload: any) => void) => {
      callbacks.set(name, callback);
      return () => undefined;
    };
    (window as unknown as { canvasWorkspace: unknown }).canvasWorkspace = {
      agent: {
        onTextDelta: listen('text'),
        onToolCall: listen('tool-call'),
        onToolResult: listen('tool-result'),
        onToolInputStart: listen('tool-input-start'),
        onToolInputDelta: listen('tool-input-delta'),
        onToolInputEnd: listen('tool-input-end'),
        onCompaction: listen('compaction'),
        onClarifyRequest: listen('clarify'),
        onChatComplete: listen('complete'),
        onRoleTurnStart: listen('role-start'),
        onRoleTurnEnd: listen('role-end'),
        conversationChat: vi.fn(async () => {
          callbacks.get('complete')?.({ ok: false, error: 'Failed after 3 attempts. Last error: terminated' });
          return { ok: true, sessionId: keyA.sessionId };
        }),
      },
    };
    mount(keyA);

    await act(async () => {
      expect(await latest?.sendMessage('hello')).toBe(true);
    });

    expect(latest?.conversationError).toBeNull();
    expect(readConversationSnapshot(keyA).messages.at(-1)).toMatchObject({
      role: 'assistant',
      turnStatus: 'failed',
      retryable: true,
    });
  });

  it('shows a tool-first reply while its input streams', async () => {
    const callbacks = new Map<string, (payload: any) => void>();
    const listen = (name: string) => (_sessionId: string, callback: (payload: any) => void) => {
      callbacks.set(name, callback);
      return () => undefined;
    };
    (window as unknown as { canvasWorkspace: unknown }).canvasWorkspace = {
      agent: {
        onTextDelta: listen('text'),
        onToolCall: listen('tool-call'),
        onToolResult: listen('tool-result'),
        onToolInputStart: listen('tool-input-start'),
        onToolInputDelta: listen('tool-input-delta'),
        onToolInputEnd: listen('tool-input-end'),
        onCompaction: listen('compaction'),
        onClarifyRequest: listen('clarify'),
        onChatComplete: listen('complete'),
        onRoleTurnStart: listen('role-start'),
        onRoleTurnEnd: listen('role-end'),
        conversationChat: vi.fn(async () => ({ ok: true, sessionId: keyA.sessionId })),
      },
    };
    mount(keyA);

    await act(async () => {
      await latest?.sendMessage('run a tool');
      callbacks.get('tool-input-start')?.({ id: 'call-1', toolName: 'bash' });
      callbacks.get('tool-input-delta')?.({ id: 'call-1', delta: '{"command":' });
    });

    expect(readConversationSnapshot(keyA).messages.at(-1)).toMatchObject({
      role: 'assistant',
      contentBlocks: [{ type: 'tool', toolCallId: 'call-1' }],
    });
    expect(latest?.streamingTools).toMatchObject([
      { name: 'bash', inputStreaming: true, partialInput: '{"command":' },
    ]);
  });

  it('tracks relay progress when a handoff expands the queue mid-turn', async () => {
    const callbacks = new Map<string, (payload: any) => void>();
    const listen = (name: string) => (_sessionId: string, callback: (payload: any) => void) => {
      callbacks.set(name, callback);
      return () => undefined;
    };
    const agent = {
      onTextDelta: listen('text'),
      onToolCall: listen('tool-call'),
      onToolResult: listen('tool-result'),
      onToolInputStart: listen('tool-input-start'),
      onToolInputDelta: listen('tool-input-delta'),
      onToolInputEnd: listen('tool-input-end'),
      onCompaction: listen('compaction'),
      onClarifyRequest: listen('clarify'),
      onChatComplete: listen('complete'),
      onRoleTurnStart: listen('role-start'),
      onRoleTurnEnd: listen('role-end'),
      conversationChat: vi.fn(async () => ({ ok: true, sessionId: keyA.sessionId })),
    };
    (window as unknown as { canvasWorkspace: unknown }).canvasWorkspace = { agent };
    mount(keyA);

    await act(async () => {
      expect(await latest?.sendMessage('review this')).toBe(true);
    });

    const reviewer = { id: 'reviewer', name: 'Reviewer', color: '#d9730d' };
    const architect = { id: 'architect', name: 'Architect', color: '#2383e2', namedBy: 'Reviewer' };
    act(() => callbacks.get('role-start')?.({ index: 0, total: 1, queue: [reviewer] }));
    expect(latest?.relay).toMatchObject({ speaking: 0, total: 1 });

    act(() => callbacks.get('role-end')?.({ index: 0, total: 2 }));
    act(() => callbacks.get('role-start')?.({ index: 1, total: 2, queue: [reviewer, architect] }));
    expect(latest?.relay).toMatchObject({
      speaking: 1,
      total: 2,
      queue: [reviewer, architect],
    });

    act(() => callbacks.get('role-end')?.({ index: 1, total: 2 }));
    expect(latest?.relay?.speaking).toBe(2);

    // Main returns one attributed reply per speaker; the live thread shows
    // each of them, not only the final speaker.
    act(() => callbacks.get('complete')?.({
      ok: true,
      response: 'done',
      speakerRole: architect,
      assistantMessages: [
        { role: 'assistant', content: 'Needs a schema.', timestamp: 2, speakerRoleName: 'Reviewer' },
        { role: 'assistant', content: 'done', timestamp: 3, speakerRoleName: 'Architect' },
      ],
    }));
    expect(latest?.relay).toBeNull();
    expect(latest?.messages.map((message) => [message.role, message.content, message.speakerRoleName])).toEqual([
      ['user', 'review this', undefined],
      ['assistant', 'Needs a schema.', 'Reviewer'],
      ['assistant', 'done', 'Architect'],
    ]);
  });

  it('flushes text before tool starts and preserves order through completion', async () => {
    const callbacks = new Map<string, (payload: any) => void>();
    const listen = (name: string) => (_sessionId: string, callback: (payload: any) => void) => {
      callbacks.set(name, callback);
      return () => undefined;
    };
    const agent = {
      onTextDelta: listen('text'),
      onToolCall: listen('call'),
      onToolResult: listen('result'),
      onToolInputStart: listen('start'),
      onToolInputDelta: listen('delta'),
      onToolInputEnd: listen('end'),
      onCompaction: listen('compaction'),
      onClarifyRequest: listen('clarify'),
      onChatComplete: listen('complete'),
      onRoleTurnStart: listen('role-start'),
      onRoleTurnEnd: listen('role-end'),
      conversationChat: vi.fn(async () => ({ ok: true, sessionId: keyA.sessionId })),
    };
    (window as unknown as { canvasWorkspace: unknown }).canvasWorkspace = { agent };
    mount(keyA);
    await act(async () => { await latest?.sendMessage('inspect'); });
    act(() => {
      callbacks.get('text')?.('Before');
      callbacks.get('start')?.({ id: 'a', toolName: 'read' });
      callbacks.get('call')?.({ toolCallId: 'a', name: 'read', args: {} });
      callbacks.get('text')?.('Between');
      callbacks.get('call')?.({ toolCallId: 'b', name: 'read', args: {} });
      callbacks.get('result')?.({ toolCallId: 'b', name: 'read', result: 'second' });
      callbacks.get('result')?.({ toolCallId: 'a', name: 'read', result: 'first' });
      callbacks.get('text')?.('Done');
      callbacks.get('complete')?.({ ok: true, response: 'Done' });
    });
    const message = latest?.messages.find(item => item.role === 'assistant');
    expect(message?.content).toBe('BeforeBetweenDone');
    expect(message?.contentBlocks).toEqual([
      { type: 'text', text: 'Before' },
      { type: 'tool', toolId: 1, toolCallId: 'a' },
      { type: 'text', text: 'Between' },
      { type: 'tool', toolId: 2, toolCallId: 'b' },
      { type: 'text', text: 'Done' },
    ]);
    expect(message?.toolCalls?.map(tool => tool.toolCallId)).toEqual(['a', 'b']);
  });

  it('targets run controls at the selected conversation after switching', async () => {
    const conversationAbort = vi.fn(async () => ({ ok: true }));
    const conversationStopRelay = vi.fn(async () => ({ ok: true }));
    (window as unknown as { canvasWorkspace: unknown }).canvasWorkspace = {
      agent: { conversationAbort, conversationStopRelay },
    };
    setConversationLoading(keyA, true);
    setConversationLoading(keyB, true);
    mount(keyA);
    rerender(keyB);

    await act(async () => {
      expect(await latest?.abort()).toBe(true);
      expect(readConversationSnapshot(keyB).status).toBe('running');
      expect(await latest?.stopRelay()).toBe(true);
    });

    expect(conversationAbort).toHaveBeenCalledWith(scope, 'session-b');
    expect(conversationStopRelay).toHaveBeenCalledWith(scope, 'session-b');
  });

  it('rejects a stale surface send when the shared conversation is already running', async () => {
    const listen = () => () => undefined;
    const conversationChat = vi.fn(async () => ({ ok: true, sessionId: 'session-a' }));
    (window as unknown as { canvasWorkspace: unknown }).canvasWorkspace = {
      agent: {
        onTextDelta: listen,
        onToolCall: listen,
        onToolResult: listen,
        onToolInputStart: listen,
        onToolInputDelta: listen,
        onToolInputEnd: listen,
        onCompaction: listen,
        onClarifyRequest: listen,
        onChatComplete: listen,
        onRoleTurnStart: listen,
        onRoleTurnEnd: listen,
        conversationChat,
      },
    };
    mount(keyA);
    const staleSend = latest?.sendMessage;
    act(() => setConversationLoading(keyA, true));

    expect(await staleSend?.('second turn')).toBe(false);
    expect(conversationChat).not.toHaveBeenCalled();
  });

  it('isolates clarifyInput and expandedTools across conversations and sets relay.stopping optimistically', async () => {
    const callbacks = new Map<string, (payload: any) => void>();
    const listen = (name: string) => (_sessionId: string, callback: (payload: any) => void) => {
      callbacks.set(name, callback);
      return () => undefined;
    };
    let resolveStop: ((value: { ok: boolean }) => void) | undefined;
    const conversationStopRelay = vi.fn(() => new Promise<{ ok: boolean }>((resolve) => {
      resolveStop = resolve;
    }));
    (window as unknown as { canvasWorkspace: unknown }).canvasWorkspace = {
      agent: {
        onTextDelta: listen('text'),
        onToolCall: listen('call'),
        onToolResult: listen('result'),
        onToolInputStart: listen('start'),
        onToolInputDelta: listen('delta'),
        onToolInputEnd: listen('end'),
        onCompaction: listen('compaction'),
        onClarifyRequest: listen('clarify'),
        onChatComplete: listen('complete'),
        onRoleTurnStart: listen('role-start'),
        onRoleTurnEnd: listen('role-end'),
        conversationChat: vi.fn(async () => ({ ok: true, sessionId: 'session-a' })),
        conversationStopRelay,
      },
    };

    mount(keyA);
    act(() => {
      latest!.setClarifyInput('Draft for A');
      latest!.toggleToolExpand(42);
    });
    expect(latest?.clarifyInput).toBe('Draft for A');
    expect(latest?.expandedTools.has(42)).toBe(true);

    rerender(keyB);
    expect(latest?.clarifyInput).toBe('');
    expect(latest?.expandedTools.has(42)).toBe(false);

    rerender(keyA);
    expect(latest?.clarifyInput).toBe('Draft for A');
    expect(latest?.expandedTools.has(42)).toBe(true);

    await act(async () => {
      void latest!.sendMessage('start relay');
    });
    act(() => {
      callbacks.get('role-start')?.({ index: 0, total: 3, queue: [] });
    });
    expect(latest?.relay).toEqual({ speaking: 0, total: 3, queue: [] });

    // Relay is scoped to conversation A and does not leak into conversation B.
    rerender(keyB);
    expect(latest?.relay).toBeNull();
    rerender(keyA);
    expect(latest?.relay).toEqual({ speaking: 0, total: 3, queue: [] });

    // stopRelay sets stopping: true immediately before IPC resolves, and rolls back if !ok.
    let stopPromise: Promise<boolean> | undefined;
    act(() => {
      stopPromise = latest!.stopRelay();
    });
    expect(latest?.relay?.stopping).toBe(true);

    await act(async () => {
      resolveStop?.({ ok: false });
      expect(await stopPromise).toBe(false);
    });
    expect(latest?.relay?.stopping).toBe(false);
  });

  it('sends messages on non-secure HTTP origins where crypto.randomUUID is unavailable', async () => {
    const conversationChat = vi.fn(async (..._args: unknown[]) => ({ ok: true, sessionId: keyA.sessionId }));
    (window as unknown as { canvasWorkspace: unknown }).canvasWorkspace = {
      agent: {
        onTextDelta: () => () => {},
        onToolCall: () => () => {},
        onToolResult: () => () => {},
        onToolInputStart: () => () => {},
        onToolInputDelta: () => () => {},
        onToolInputEnd: () => () => {},
        onCompaction: () => () => {},
        onClarifyRequest: () => () => {},
        onChatComplete: () => () => {},
        onRoleTurnStart: () => () => {},
        onRoleTurnEnd: () => () => {},
        conversationChat,
      },
    };
    vi.stubGlobal('crypto', {
      getRandomValues: (bytes: Uint8Array) => {
        for (let i = 0; i < bytes.length; i += 1) bytes[i] = i + 1;
        return bytes;
      },
    });
    try {
      mount(keyA);
      let sent = false;
      await act(async () => {
        sent = await latest!.sendMessage('你好');
      });
      expect(sent).toBe(true);
      expect(conversationChat).toHaveBeenCalledOnce();
      const traceArg = conversationChat.mock.calls[0]?.[7] as { runId?: string } | undefined;
      expect(traceArg?.runId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

it('rolls back refused queue echoes and verifies a lost retry only against the original run and session', async () => {
  const key = conversationKey(scope, 'verify-queue');
  const noop = () => () => undefined;
  const conversationChat = vi.fn()
    .mockResolvedValueOnce({ ok: false, error: 'refused' })
    .mockRejectedValueOnce(new Error('connection dropped'));
  const getHistory = vi.fn();
  const agent = {
    onTextDelta: noop, onToolCall: noop, onToolResult: noop, onToolInputStart: noop,
    onToolInputDelta: noop, onToolInputEnd: noop, onCompaction: noop, onClarifyRequest: noop,
    onRoleTurnStart: noop, onRoleTurnEnd: noop, onChatComplete: noop,
    conversationChat, getHistory,
    getScopeRunStatus: vi.fn(async () => ({ ok: true, active: false })),
  };
  (window as unknown as { canvasWorkspace: unknown }).canvasWorkspace = { agent };
  setConversationLoading(key, true);
  mount(key);
  await act(async () => {
    await latest!.submitRunInput('follow-up', 'queued', { scope: 'selected_nodes' });
    await latest!.submitRunInput('follow-up', 'later');
    setConversationLoading(key, false);
  });
  expect(conversationChat).toHaveBeenCalledOnce();
  expect(latest!.messages).toEqual([]);
  expect(latest!.runQueue.queuedInputs.map(row => row.status)).toEqual(['failed', 'held']);
  await act(async () => { await latest!.runQueue.queuedInputs[0].retry!('edited'); });
  expect(conversationChat.mock.calls[1].slice(0, 3)).toEqual([scope, key.sessionId, 'edited']);
  expect(conversationChat.mock.calls[1][4]).toEqual({
    scope: 'selected_nodes', expectedConversationSessionId: key.sessionId,
  });
  const { runId } = conversationChat.mock.calls[1][7];
  expect(latest!.runQueue.queuedInputs[0].status).toBe('unknown');
  const messages = [{ role: 'assistant', content: 'ok', runId, timestamp: 1 }];
  getHistory.mockResolvedValueOnce({ ok: true, activeSessionId: 'other', messages })
    .mockResolvedValueOnce({ ok: true, activeSessionId: key.sessionId, messages });
  await act(async () => { await latest!.runQueue.queuedInputs[0].verify!(); });
  expect(latest!.runQueue.queuedInputs).toHaveLength(2);
  await act(async () => { await latest!.runQueue.queuedInputs[0].verify!(); });
  expect(latest!.runQueue.queuedInputs.map(row => row.text)).toEqual(['later']);
  expect(conversationChat).toHaveBeenCalledTimes(2);
});

const image = { id: 'img', path: '/tmp/file.png', fileName: 'file.png', mimeType: 'image/png', status: 'ready' as const };

it('queues complete input on the host without replacing the current observer or sending again on idle', async () => {
  const key = conversationKey(scope, 'host-queue');
  const conversationEnqueue = vi.fn().mockResolvedValue({ ok: true, runId: 'next' });
  const conversationChat = vi.fn();
  const enqueueChatRoom = vi.fn();
  (window as unknown as { canvasWorkspace: unknown }).canvasWorkspace = {
    agent: { conversationEnqueue, conversationChat },
    remoteVps: { enqueueChatRoom },
  };
  setConversationLoading(key, true, 'first');
  mount(key);
  await act(async () => {
    expect(await latest!.submitRunInput('follow-up', 'next', { executionMode: 'ask' }, [image])).toBe(true);
  });
  expect(conversationEnqueue).toHaveBeenCalledWith(scope, key.sessionId, {
    message: 'next',
    attachments: [image],
    mentionedWorkspaceIds: [],
    requestContext: { executionMode: 'ask', expectedConversationSessionId: key.sessionId },
    trace: { runId: expect.any(String), submittedAt: expect.any(Number) },
  });
  expect(readConversationSnapshot(key).runId).toBe('first');
  expect(latest!.runQueue.queuedInputs).toHaveLength(0);
  rerender(keyB);
  act(() => setConversationLoading(key, false));
  rerender(key);
  expect(conversationChat).not.toHaveBeenCalled();
  expect(enqueueChatRoom).not.toHaveBeenCalled();
});

it('preserves the attachment-only local fallback and does not reserve an already claimed room twice', async () => {
  const key = conversationKey(scope, 'local-queue');
  const conversationEnqueue = vi.fn().mockResolvedValue({ ok: true, fallback: true });
  const conversationChat = vi.fn().mockResolvedValue({ ok: true });
  const enqueueChatRoom = vi.fn().mockResolvedValue({ ok: true, queuedItem: { id: 'queued' } });
  const noop = () => () => undefined;
  (window as unknown as { canvasWorkspace: unknown }).canvasWorkspace = {
    agent: {
      conversationEnqueue, conversationChat, onTextDelta: noop, onToolCall: noop, onToolResult: noop,
      onToolInputStart: noop, onToolInputDelta: noop, onToolInputEnd: noop, onCompaction: noop,
      onClarifyRequest: noop, onRoleTurnStart: noop, onRoleTurnEnd: noop, onChatComplete: noop,
    },
    remoteVps: { enqueueChatRoom },
  };
  setConversationLoading(key, true, 'first');
  mount(key);
  await act(async () => {
    expect(await latest!.submitRunInput('follow-up', '', { executionMode: 'ask' }, [image])).toBe(true);
    setConversationLoading(key, false);
  });
  expect(conversationChat).not.toHaveBeenCalled();
  expect(enqueueChatRoom).toHaveBeenCalledWith(key.storeId, key.sessionId, '', expect.objectContaining({
    attachments: [image],
    requestContext: { executionMode: 'ask', expectedConversationSessionId: key.sessionId },
  }));
  const input = enqueueChatRoom.mock.calls[0][3];
  await act(async () => {
    expect(await latest!.sendClaimedMessage('preview', input)).toBe(true);
  });
  expect(enqueueChatRoom).toHaveBeenCalledTimes(1);
  expect(conversationChat).toHaveBeenCalledWith(scope, key.sessionId, '', [], input.requestContext, [image], undefined, input.trace);
});
