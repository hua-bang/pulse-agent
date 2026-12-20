// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteVpsChatRoomEvent } from '../../../../../../../shared/api/remote-vps';
import type { AgentChatMessage } from '../../../../../types';
import { I18nProvider } from '../../../../../i18n';
import { onConversationAttachRequest } from '../../../runtime/conversationAttachRequest';
import { useSharedChatRoom, type SharedChatRoomState } from './useSharedChatRoom';

vi.mock('../../../../../shared/appShell', () => ({
  useAppShell: () => ({ notify: vi.fn() }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('useSharedChatRoom streaming deduplication', () => {
  let host: HTMLDivElement;
  let emitEvent: ((ev: RemoteVpsChatRoomEvent) => void) | null = null;
  let latest: SharedChatRoomState | null = null;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    emitEvent = null;
    latest = null;
    (window as unknown as { canvasWorkspace: unknown }).canvasWorkspace = {
      remoteVps: {
        getConfig: vi.fn(async () => ({ ok: true, config: { kind: 'vps', remoteWorkspaceId: 'ws-1' } })),
        subscribeChatRoom: vi.fn(async () => ({ ok: true })),
        unsubscribeChatRoom: vi.fn(async () => ({ ok: true })),
        getChatRoomState: vi.fn(async () => ({ ok: true, activeTurn: null, queue: [] })),
        onChatRoomEvent: vi.fn((cb: (ev: RemoteVpsChatRoomEvent) => void) => {
          emitEvent = cb;
          return () => {
            emitEvent = null;
          };
        }),
        streamChatRoom: vi.fn(async () => ({ ok: true })),
        releaseChatRoom: vi.fn(async () => ({ ok: true })),
        setChatRoomTyping: vi.fn(async () => ({ ok: true })),
      },
    };
  });

  afterEach(() => {
    host.remove();
  });

  function Harness(props: {
    messages: AgentChatMessage[];
    loading: boolean;
    conversationId?: string;
    reloadSession?: (sessionId?: string) => void;
    sendMessage?: (message: string) => boolean | Promise<boolean>;
  }) {
    latest = useSharedChatRoom({
      workspaceId: 'ws-1',
      conversationId: props.conversationId ?? 'sess-1',
      messages: props.messages,
      loading: props.loading,
      input: '',
      mentionOpen: false,
      onSubmit: async () => true,
      onKeyDown: () => {},
      sendMessage: props.sendMessage ?? (() => {}),
      reloadSession: props.reloadSession ?? (() => {}),
    });
    return null;
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
  }

  const pending = { id: 'q1', message: 'A only', clientId: 'self', self: true, senderName: 'Me', createdAt: 1 };
  const ended = {
    workspaceId: 'ws-1',
    conversationId: 'sess-1',
    turnEnded: true,
    endedBySelf: true,
    activeTurn: null,
    queue: [pending],
  };

  it('cancels a scheduled claim on switch and restores an in-flight claim to the original room', async () => {
    vi.useFakeTimers();
    const api = window.canvasWorkspace.remoteVps;
    const claim = deferred<{ ok: boolean; claimed: boolean; nextItem: typeof pending }>();
    api.claimChatRoom = vi.fn(() => claim.promise);
    api.enqueueChatRoom = vi.fn(async () => ({ ok: true, queuedItem: pending }));
    const sendMessage = vi.fn(() => true);
    const root = createRoot(host);
    const render = async (conversationId: string) => act(async () => {
      root.render(createElement(I18nProvider, null, createElement(Harness, {
        messages: [], loading: false, conversationId, sendMessage,
      })));
    });
    try {
      await render('sess-1');
      act(() => emitEvent?.(ended));
      await render('sess-2');
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(api.claimChatRoom).not.toHaveBeenCalled();
      await render('sess-1');
      act(() => emitEvent?.(ended));
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(api.claimChatRoom).toHaveBeenCalledTimes(1);
      await render('sess-2');
      await act(async () => { claim.resolve({ ok: true, claimed: true, nextItem: pending }); });
      expect(sendMessage).not.toHaveBeenCalled();
      expect(api.enqueueChatRoom).toHaveBeenCalledWith('ws-1', 'sess-1', 'A only', undefined);
      expect(api.releaseChatRoom).toHaveBeenCalledWith('ws-1', 'sess-1');
      expect(latest?.queue).toEqual([]);
    } finally {
      act(() => root.unmount());
      vi.useRealTimers();
    }
  });

  it.each(['refused', 'rejected'])('waits for idle then restores a %s queue send without looping', async outcome => {
    vi.useFakeTimers();
    const api = window.canvasWorkspace.remoteVps;
    const restored = { ...pending, id: 'restored' };
    api.claimChatRoom = vi.fn(async () => ({ ok: true, claimed: true, nextItem: pending }));
    api.enqueueChatRoom = vi.fn(async () => ({ ok: true, queuedItem: restored }));
    const sendMessage = vi.fn(async () => {
      if (outcome === 'rejected') throw new Error('send failed');
      return false;
    });
    const root = createRoot(host);
    const render = async (loading: boolean) => act(async () => {
      root.render(createElement(I18nProvider, null, createElement(Harness, { messages: [], loading, sendMessage })));
    });
    try {
      await render(true);
      act(() => emitEvent?.(ended));
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(api.claimChatRoom).not.toHaveBeenCalled();
      await render(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(sendMessage).toHaveBeenCalledWith('A only', undefined);
      expect(api.enqueueChatRoom).toHaveBeenCalledWith('ws-1', 'sess-1', 'A only', undefined);
      expect(api.releaseChatRoom).toHaveBeenCalledTimes(1);
      act(() => emitEvent?.({ ...ended, queue: [restored] }));
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(api.claimChatRoom).toHaveBeenCalledTimes(1);
    } finally {
      act(() => root.unmount());
      vi.useRealTimers();
    }
  });

  it('reconciles an empty room on SSE reconnect and ignores a stale GET after a newer event', async () => {
    const api = window.canvasWorkspace.remoteVps;
    const reloadSession = vi.fn();
    const first = deferred<{ ok: boolean; activeTurn: null; queue: typeof pending[] }>();
    api.getChatRoomState = vi.fn().mockReturnValueOnce(first.promise)
      .mockResolvedValue({ ok: true, activeTurn: null, queue: [] });
    const root = createRoot(host);
    await act(async () => {
      root.render(createElement(I18nProvider, null, createElement(Harness, { messages: [], loading: false, reloadSession })));
    });
    const queued = { ...pending, runId: 'daemon' };
    act(() => emitEvent?.({ ...ended, queue: [queued] }));
    await act(async () => { first.resolve({ ok: true, activeTurn: null, queue: [] }); });
    expect(latest?.queue).toEqual([queued]);
    await act(async () => {
      emitEvent?.({ workspaceId: 'ws-1', conversationId: '', activeTurn: null, queue: [], reconnected: true });
    });
    expect(latest?.queue).toEqual([]);
    expect(reloadSession).toHaveBeenCalledWith('sess-1');
    act(() => root.unmount());
  });

  it('attaches a self-queued daemon run after the previous stream settles, once per run', async () => {
    const listener = vi.fn();
    const unsubscribe = onConversationAttachRequest(listener);
    const root = createRoot(host);
    const render = async (loading: boolean) => act(async () => {
      root.render(createElement(I18nProvider, null, createElement(Harness, { messages: [], loading })));
    });
    const activeTurn = {
      conversationId: 'sess-1', clientId: 'me', senderName: 'Me', text: '',
      self: true, startedAt: 10, updatedAt: 11, runId: 'queued-1',
    };
    try {
      await render(true);
      act(() => emitEvent?.({ ...ended, activeTurn, queue: [] }));
      expect(listener).not.toHaveBeenCalled();
      await render(false);
      expect(listener).toHaveBeenCalledWith('ws-1', 'sess-1');
      act(() => emitEvent?.({ ...ended, activeTurn: { ...activeTurn, text: 'delta' }, queue: [] }));
      expect(listener).toHaveBeenCalledTimes(1);
      act(() => emitEvent?.({ ...ended, activeTurn: { ...activeTurn, runId: 'queued-2' }, queue: [] }));
      expect(listener).toHaveBeenCalledTimes(2);
      const desktop = { ...activeTurn, runId: undefined, desktopRunId: 'desktop-1' };
      act(() => emitEvent?.({ ...ended, activeTurn: desktop, queue: [] }));
      expect(listener).toHaveBeenCalledTimes(2);
      act(() => emitEvent?.({ ...ended, activeTurn: { ...desktop, self: false }, queue: [] }));
      expect(listener).toHaveBeenCalledTimes(3);
    } finally {
      unsubscribe();
      act(() => root.unmount());
    }
  });

  it('never appends a duplicate peer bubble while locally loading, and updates trailing assistant in place', async () => {
    const root = createRoot(host);
    const initial: AgentChatMessage[] = [
      { role: 'user', content: 'hi', timestamp: 1 },
      { role: 'assistant', content: 'old partial', timestamp: 2 },
    ];

    await act(async () => {
      root.render(
        createElement(I18nProvider, null, createElement(Harness, { messages: initial, loading: true })),
      );
      await Promise.resolve();
    });

    act(() => {
      emitEvent?.({
        workspaceId: 'ws-1',
        conversationId: 'sess-1',
        activeTurn: {
          clientId: 'other-mac',
          senderName: 'Mac',
          conversationId: 'sess-1',
          prompt: 'hi',
          text: 'updated stream',
          startedAt: 1,
          updatedAt: 3,
          self: false,
        },
        queue: [],
      });
    });

    // While loading=true, local stream owns rendering — no extra peer message appended.
    expect(latest?.displayMessages).toHaveLength(2);
    expect(latest?.displayMessages[1].content).toBe('old partial');

    // Once loading=false, peer turn updates the matching trailing assistant message in-place (no duplicate user/assistant).
    await act(async () => {
      root.render(
        createElement(I18nProvider, null, createElement(Harness, { messages: initial, loading: false })),
      );
    });
    expect(latest?.displayMessages).toHaveLength(2);
    expect(latest?.displayMessages[0].content).toBe('hi');
    expect(latest?.displayMessages[1].content).toBe('updated stream');

    await act(async () => {
      root.unmount();
    });
  });

  it('keeps a new draft chat free of another session\'s live turn', async () => {
    const root = createRoot(host);
    const reloadSession = vi.fn();

    await act(async () => {
      root.render(
        createElement(
          I18nProvider,
          null,
          createElement(Harness, { messages: [], loading: false, conversationId: 'draft-local-1', reloadSession }),
        ),
      );
      await Promise.resolve();
    });

    act(() => {
      emitEvent?.({
        workspaceId: 'ws-1',
        conversationId: 'sess-new-42',
        activeTurn: {
          clientId: 'other-mac',
          senderName: 'Mac',
          conversationId: 'sess-new-42',
          prompt: 'hello from Mac',
          text: 'streaming reply',
          startedAt: 1,
          updatedAt: 2,
          self: false,
        },
        queue: [],
      });
    });

    // A peer's turn in another session must not stream into this draft.
    expect(latest?.displayMessages).toHaveLength(0);

    act(() => {
      emitEvent?.({
        workspaceId: 'ws-1',
        conversationId: 'sess-new-42',
        activeTurn: null,
        queue: [],
        turnEnded: true,
        endedBySelf: false,
      });
    });

    expect(reloadSession).not.toHaveBeenCalled();

    await act(async () => {
      root.unmount();
    });
  });

  it('isolates concurrent conversations and clears stale peer turn when switching sessions', async () => {
    const root = createRoot(host);
    const sess1Msgs: AgentChatMessage[] = [{ role: 'user', content: 'S1 Q', timestamp: 1 }];
    const sess2Msgs: AgentChatMessage[] = [{ role: 'user', content: 'S2 Q', timestamp: 2 }];

    await act(async () => {
      root.render(
        createElement(
          I18nProvider,
          null,
          createElement(Harness, { messages: sess1Msgs, loading: false, conversationId: 'sess-1' }),
        ),
      );
      await Promise.resolve();
    });

    // Session 1 receives a live peer turn
    act(() => {
      emitEvent?.({
        workspaceId: 'ws-1',
        conversationId: 'sess-1',
        activeTurn: {
          clientId: 'peer-a',
          senderName: 'Alice',
          conversationId: 'sess-1',
          prompt: 'S1 Q',
          text: 'S1 streaming...',
          startedAt: 1,
          updatedAt: 2,
          self: false,
        },
        queue: [],
      });
    });
    expect(latest?.displayMessages).toHaveLength(2);
    expect(latest?.displayMessages[1].content).toBe('S1 streaming...');

    // Switch to Session 2 — stale Session 1 activeTurn must clear immediately
    await act(async () => {
      root.render(
        createElement(
          I18nProvider,
          null,
          createElement(Harness, { messages: sess2Msgs, loading: false, conversationId: 'sess-2' }),
        ),
      );
      await Promise.resolve();
    });
    expect(latest?.displayMessages).toHaveLength(1);
    expect(latest?.displayMessages[0].content).toBe('S2 Q');

    // Further Session 1 broadcast events must NOT bleed into Session 2
    act(() => {
      emitEvent?.({
        workspaceId: 'ws-1',
        conversationId: 'sess-1',
        activeTurn: {
          clientId: 'peer-a',
          senderName: 'Alice',
          conversationId: 'sess-1',
          prompt: 'S1 Q',
          text: 'S1 more text...',
          startedAt: 1,
          updatedAt: 3,
          self: false,
        },
        queue: [],
      });
    });
    expect(latest?.displayMessages).toHaveLength(1);
    expect(latest?.displayMessages[0].content).toBe('S2 Q');

    await act(async () => {
      root.unmount();
    });
  });

  it('exposes peerStreaming without static ellipsis text while a peer turn or queue is waiting', async () => {
    const root = createRoot(host);

    await act(async () => {
      root.render(
        createElement(I18nProvider, null, createElement(Harness, { messages: [], loading: false })),
      );
      await Promise.resolve();
    });

    act(() => {
      emitEvent?.({
        workspaceId: 'ws-1',
        conversationId: 'sess-1',
        activeTurn: {
          clientId: 'peer-a',
          senderName: 'jasperhu',
          conversationId: 'sess-1',
          prompt: '一期做的啥',
          text: '',
          startedAt: 100,
          updatedAt: 100,
          self: false,
        },
        queue: [],
      });
    });

    expect(latest?.peerStreaming).toBe(true);
    expect(latest?.displayMessages).toHaveLength(2);
    expect(latest?.displayMessages[0]).toMatchObject({ role: 'user', senderName: 'jasperhu', content: '一期做的啥' });
    expect(latest?.displayMessages[1]).toMatchObject({ role: 'assistant', content: '' });

    act(() => {
      emitEvent?.({
        workspaceId: 'ws-1',
        conversationId: 'sess-1',
        activeTurn: null,
        queue: [
          {
            id: 'q-1',
            clientId: 'peer-a',
            senderName: 'jasperhu',
            message: 'queued question',
            createdAt: 200,
            self: false,
          },
        ],
      });
    });

    expect(latest?.peerStreaming).toBe(true);
    expect(latest?.displayMessages).toHaveLength(1);
    expect(latest?.displayMessages[0]).toMatchObject({ role: 'user', content: 'queued question' });

    await act(async () => {
      root.unmount();
    });
  });

  it('shows a follow-up only in the queue until it starts', async () => {
    const root = createRoot(host);
    await act(async () => {
      root.render(createElement(I18nProvider, null, createElement(Harness, { messages: [], loading: false })));
    });
    const room = { workspaceId: 'ws-1', conversationId: 'sess-1' };
    const sender = { clientId: 'admin:trigger:followup', senderName: '自动回访' };
    const item = { ...sender, id: 'run-1', message: '[Follow-up Event] check', createdAt: 1 };
    act(() => emitEvent?.({ ...room, activeTurn: null, queue: [item] }));
    expect(latest?.queue).toEqual([item]);
    expect(latest?.displayMessages).toEqual([]);

    act(() => emitEvent?.({
      ...room,
      activeTurn: {
        ...sender, conversationId: room.conversationId, prompt: item.message,
        text: 'Checking', startedAt: 2, updatedAt: 3,
      },
      queue: [],
    }));
    expect(latest?.queue).toEqual([]);
    expect(latest?.displayMessages.map((message) => message.content)).toEqual([item.message, 'Checking']);
    await act(async () => root.unmount());
  });

  it('merges a live peer turn into a checkpointed interrupted assistant message without duplicating or losing tool calls', async () => {
    const root = createRoot(host);
    const checkpointedMessages = [
      { role: 'user' as const, content: '分析下这个项目 [BoxPilot]', timestamp: 90 },
      {
        role: 'assistant' as const,
        content: '我会查看仓库和公网版本。',
        failureKind: 'interrupted' as const,
        toolCalls: [{ id: 1, name: 'bash', status: 'succeeded' as const, startedAt: 95 }],
        timestamp: 100,
      },
    ];

    await act(async () => {
      root.render(
        createElement(I18nProvider, null, createElement(Harness, { messages: checkpointedMessages, loading: false })),
      );
      await Promise.resolve();
    });

    act(() => {
      emitEvent?.({
        workspaceId: 'ws-1',
        conversationId: 'sess-1',
        activeTurn: {
          clientId: 'peer-mac',
          senderName: 'hb',
          conversationId: 'sess-1',
          prompt: '分析下这个项目',
          text: '我会查看仓库和公网版本。\n我将同步四张卡片。',
          toolName: 'create_canvas_node',
          startedAt: 92,
          updatedAt: 150,
          self: false,
        },
        queue: [],
      });
    });

    expect(latest?.peerStreaming).toBe(true);
    expect(latest?.displayMessages).toHaveLength(2);
    expect(latest?.displayMessages[1].failureKind).toBeUndefined();
    expect(latest?.displayMessages[1].content).toBe('我会查看仓库和公网版本。\n我将同步四张卡片。');
    expect(latest?.displayMessages[1].toolCalls?.map((tc) => `${tc.name}:${tc.status}`)).toEqual([
      'bash:succeeded',
      'create_canvas_node:running',
    ]);

    await act(async () => {
      root.unmount();
    });
  });

  it('preserves full streamed tool timeline with args and contentOffset on the receiver', async () => {
    const root = createRoot(host);

    await act(async () => {
      root.render(
        createElement(I18nProvider, null, createElement(Harness, { messages: [], loading: false })),
      );
      await Promise.resolve();
    });

    act(() => {
      emitEvent?.({
        workspaceId: 'ws-1',
        conversationId: 'sess-1',
        activeTurn: {
          clientId: 'peer-mac',
          senderName: 'Mac',
          conversationId: 'sess-1',
          prompt: '再深度分析下',
          text: '这次重点看产品定位、架构取舍和当前材料能支持的判断',
          toolName: 'image_analyze',
          tools: [
            { id: 1, name: 'canvas_read_node', status: 'succeeded', args: { nodeId: 'node-7c62c6f2' }, startedAt: 10, finishedAt: 20 },
            { id: 2, name: 'tool_search', status: 'succeeded', args: { query: '^image_analyze$' }, startedAt: 21, finishedAt: 30 },
            { id: 3, name: 'image_analyze', status: 'running', startedAt: 31 },
          ],
          startedAt: 1,
          updatedAt: 35,
          self: false,
        },
        queue: [],
      });
    });

    expect(latest?.displayMessages).toHaveLength(2);
    expect(latest?.displayMessages[1].toolCalls).toEqual([
      { id: 1, name: 'canvas_read_node', status: 'succeeded', args: { nodeId: 'node-7c62c6f2' }, startedAt: 10, finishedAt: 20 },
      { id: 2, name: 'tool_search', status: 'succeeded', args: { query: '^image_analyze$' }, startedAt: 21, finishedAt: 30 },
      { id: 3, name: 'image_analyze', status: 'running', startedAt: 31 },
    ]);

    await act(async () => {
      root.unmount();
    });
  });

  it('lets the composer capture the entire draft before routing it to the correct queue', async () => {
    const enqueueChatRoom = vi.fn(async () => ({
      ok: true,
      claimed: false,
      queuedItem: { id: 'q-self', clientId: 'self', senderName: 'Me', message: 'follow up', createdAt: 200, self: true },
      queue: [{ id: 'q-self', clientId: 'self', senderName: 'Me', message: 'follow up', createdAt: 200, self: true }],
    }));
    const onSubmit = vi.fn(async () => true);
    const clearInput = vi.fn();
    (window as unknown as { canvasWorkspace: { remoteVps: Record<string, unknown> } }).canvasWorkspace.remoteVps.enqueueChatRoom = enqueueChatRoom;

    const root = createRoot(host);
    const editor = document.createElement('div');
    const box = document.createElement('div');
    box.dataset.h5MentionHost = 'ws-1';
    const reference = document.createElement('div');
    reference.className = 'pulse-h5-reference';
    box.append(reference, editor);
    function SubmitHarness() {
      latest = useSharedChatRoom({
        editableRef: { current: editor },
        workspaceId: 'ws-1',
        conversationId: 'sess-1',
        messages: [],
        loading: true,
        input: 'follow up',
        mentionOpen: false,
        onSubmit,
        onKeyDown: () => {},
        sendMessage: () => {},
        reloadSession: () => {},
      });
      return null;
    }

    await act(async () => {
      root.render(createElement(I18nProvider, null, createElement(SubmitHarness)));
      await Promise.resolve();
    });

    for (const state of ['loading', 'failed']) {
      reference.dataset.state = state;
      expect(await latest?.onSubmit()).toBe(false);
      expect(enqueueChatRoom).not.toHaveBeenCalled();
      expect(clearInput).not.toHaveBeenCalled();
    }
    reference.dataset.state = 'ready';
    // H5 Enter must reach the editor without enqueueing an incomplete draft.
    const data = document.documentElement.dataset;
    const original = data.pulseWeb;
    const width = vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(320);
    try {
      data.pulseWeb = 'true';
      const preventDefault = vi.fn();
      await act(async () => {
        latest?.onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault } as never);
      });
      expect(preventDefault).not.toHaveBeenCalled();
      expect(enqueueChatRoom).not.toHaveBeenCalled();
      expect(clearInput).not.toHaveBeenCalled();
    } finally {
      width.mockRestore();
      if (original === undefined) delete data.pulseWeb;
      else data.pulseWeb = original;
    }

    await act(async () => {
      await latest?.onSubmit();
    });

    expect(enqueueChatRoom).not.toHaveBeenCalled();
    expect(onSubmit).toHaveBeenCalledOnce();

    await act(async () => {
      root.unmount();
    });
  });

  it('activates chat-room sync when whole-machine local-host is running without per-canvas share config', async () => {
    const remoteVps = (window as any).canvasWorkspace.remoteVps;
    remoteVps.getConfig = vi.fn().mockResolvedValue({ ok: true, config: undefined });
    remoteVps.getLocalHostStatus = vi.fn().mockResolvedValue({ ok: true, running: true });
    const root = createRoot(host);

    await act(async () => {
      root.render(
        createElement(I18nProvider, null, createElement(Harness, { messages: [], loading: false })),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(latest?.chatRoomActive).toBe(true);
    expect(remoteVps.getChatRoomState).toHaveBeenCalledWith('ws-1', 'sess-1');

    await act(async () => {
      root.unmount();
    });
  });

  it('preserves contentBlocks order and clears stale turnStatus/errorDetails when merging a live peer turn', async () => {
    const root = createRoot(host);
    const initialMessages = [
      { role: 'user' as const, content: '直接拉', timestamp: 10 },
      {
        role: 'assistant' as const,
        content: '明白，直接拉。',
        timestamp: 20,
        turnStatus: 'failed' as const,
        failureKind: 'interrupted' as const,
        errorDetails: 'Lost the connection to the VPS run.',
        retryable: true,
      },
    ];

    await act(async () => {
      root.render(
        createElement(I18nProvider, null, createElement(Harness, { messages: initialMessages, loading: false })),
      );
      await Promise.resolve();
    });

    const blocks = [
      { type: 'thinking' as const, text: '先建备份分支', startedAt: 11, finishedAt: 15 },
      { type: 'text' as const, text: '明白，直接拉。然后 fast-forward：' },
      { type: 'tool' as const, toolId: 1 },
    ];
    act(() => {
      emitEvent?.({
        workspaceId: 'ws-1',
        conversationId: 'sess-1',
        activeTurn: {
          clientId: 'peer-mac',
          senderName: 'Mac',
          conversationId: 'sess-1',
          prompt: '直接拉',
          text: '明白，直接拉。然后 fast-forward：',
          toolName: 'bash',
          tools: [{ id: 1, name: 'bash', status: 'running', startedAt: 16 }],
          contentBlocks: blocks,
          startedAt: 10,
          updatedAt: 30,
          self: false,
        },
        queue: [],
      });
    });

    expect(latest?.displayMessages).toHaveLength(2);
    const merged = latest!.displayMessages[1];
    expect(merged.contentBlocks).toEqual(blocks);
    expect(merged.turnStatus).toBeUndefined();
    expect(merged.failureKind).toBeUndefined();
    expect(merged.errorDetails).toBeUndefined();
    expect(merged.retryable).toBeUndefined();

    await act(async () => {
      root.unmount();
    });
  });

  it('activates chat-room sync when local-host starts after initial mount and window regains focus', async () => {
    const remoteVps = (window as any).canvasWorkspace.remoteVps;
    remoteVps.getConfig = vi.fn().mockResolvedValue({ ok: true, config: undefined });
    let running = false;
    remoteVps.getLocalHostStatus = vi.fn().mockImplementation(async () => ({ ok: true, running }));
    const root = createRoot(host);

    await act(async () => {
      root.render(createElement(I18nProvider, null, createElement(Harness, { messages: [], loading: false })));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latest?.chatRoomActive).toBe(false);

    running = true;
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latest?.chatRoomActive).toBe(true);
    expect(remoteVps.subscribeChatRoom).toHaveBeenCalledWith('ws-1');

    await act(async () => {
      root.unmount();
    });
  });

  it('holds peer streaming bubble until turnEnded reload resolves and reconciles missed turnEnded on focus', async () => {
    vi.useFakeTimers();
    try {
      let resolveReload: (() => void) | null = null;
      const reloadSession = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveReload = resolve;
          }),
      );
      const remoteVps = (window as any).canvasWorkspace.remoteVps;
      const root = createRoot(host);

      await act(async () => {
        root.render(
          createElement(I18nProvider, null, createElement(Harness, { messages: [], loading: false, reloadSession })),
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      // Peer starts streaming.
      await act(async () => {
        emitEvent?.({
          workspaceId: 'ws-1',
          conversationId: 'sess-1',
          activeTurn: {
            clientId: 'peer-1',
            senderName: 'Peer',
            conversationId: 'sess-1',
            prompt: 'hi',
            text: 'streaming answer',
            startedAt: 1,
            updatedAt: 2,
            self: false,
          },
          queue: [],
        });
      });
      expect(latest?.displayMessages.some((m) => m.content === 'streaming answer')).toBe(true);

      // turnEnded arrives while reloadSession is still pending: bubble must remain visible.
      await act(async () => {
        emitEvent?.({
          workspaceId: 'ws-1',
          conversationId: 'sess-1',
          activeTurn: null,
          queue: [],
          turnEnded: true,
          endedBySelf: false,
        });
      });
      expect(reloadSession).toHaveBeenCalledTimes(1);
      expect(latest?.displayMessages.some((m) => m.content === 'streaming answer')).toBe(true);

      // Once reloadSession resolves, activeTurn clears, and 600ms settle reload fires.
      await act(async () => {
        resolveReload?.();
        await Promise.resolve();
      });
      expect(latest?.activeTurn).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(650);
      });
      expect(reloadSession).toHaveBeenCalledTimes(2);

      // Simulate a peer turn whose turnEnded was missed while asleep, then window focuses.
      await act(async () => {
        emitEvent?.({
          workspaceId: 'ws-1',
          conversationId: 'sess-1',
          activeTurn: {
            clientId: 'peer-2',
            senderName: 'Peer',
            conversationId: 'sess-1',
            prompt: 'q2',
            text: 'partial',
            startedAt: 10,
            updatedAt: 20,
            self: false,
          },
          queue: [],
        });
      });
      remoteVps.getChatRoomState = vi.fn().mockResolvedValue({ ok: true, activeTurn: null, queue: [] });
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(latest?.activeTurn).toBeNull();
      expect(reloadSession).toHaveBeenCalledTimes(3);

      await act(async () => {
        root.unmount();
      });
    } finally {
      vi.useRealTimers();
    }
  });
});


