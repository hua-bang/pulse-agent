// @vitest-environment happy-dom
import {
  encodeStructuredWorkerSnapshot,
  type StructuredWorkerSnapshot,
} from '@pulse-coder/canvas-agent-tools/worker-dispatch';
import { act, createRef, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../../../i18n';
import type { AgentChatMessage, ToolCallStatus } from '../../../../../types';
import { ChatView } from '..';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const dispatch: ToolCallStatus = {
  id: 1,
  name: 'worker_dispatch',
  status: 'succeeded',
  result: JSON.stringify({
    agentType: 'codex',
    title: 'Review changes',
    dispatchId: 'job',
    ptySessionId: 'worker:job',
  }),
};
const send: ToolCallStatus = {
  id: 2,
  name: 'worker_send',
  status: 'succeeded',
  args: { ptySessionId: 'worker:job', input: 'Continue' },
  result: JSON.stringify({ ok: true, sent: true, ptySessionId: 'worker:job' }),
};

function snapshot(
  state: StructuredWorkerSnapshot['state'],
  updatedAt: number,
  sessionId = 'session',
  overrides: Partial<StructuredWorkerSnapshot> = {},
) {
  return {
    ok: true,
    text: encodeStructuredWorkerSnapshot({
      dispatchId: 'job',
      sessionId,
      ptySessionId: 'worker:job',
      agentType: 'codex',
      title: 'Review changes',
      cwd: '/repo',
      mode: 'structured',
      state,
      startedAt: 1,
      updatedAt,
      finishedAt: state === 'completed' ? updatedAt : undefined,
      stepCount: 2,
      summaryLine: 'Check the diff',
      logLines: [],
      progressLines: ['Read file', 'Check the diff'],
      finalResult: state === 'completed' ? 'Old result' : undefined,
      ...overrides,
    }),
  };
}

const getScrollback = vi.fn<() => Promise<{ ok: boolean; text?: string }>>();
const kill = vi.fn();
function pendingRead() {
  let resolve!: (value: ReturnType<typeof snapshot>) => void;
  const promise = new Promise<ReturnType<typeof snapshot>>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}
let host: HTMLDivElement;
let root: Root;
const trigger = () => host.querySelector<HTMLButtonElement>('.chat-worker-overview__trigger');
const row = () => document.querySelector<HTMLButtonElement>('.chat-worker-overview__row');
const detail = () => document.querySelector('[data-worker-detail-id]');
const stopButton = () => host.querySelector<HTMLButtonElement>('.chat-worker-card__stop-btn');

function message(...toolCalls: ToolCallStatus[]): AgentChatMessage {
  return { role: 'assistant', content: 'Reply', timestamp: 1, toolCalls };
}

async function render(
  messages: AgentChatMessage[],
  overrides: Partial<ComponentProps<typeof ChatView>['thread']> = {},
) {
  await act(async () => {
    root.render(
      <I18nProvider>
        <ChatView
          chrome={{}}
          thread={{
            messages,
            conversationKey: 'session',
            loading: false,
            workspaceId: 'workspace',
            streamingTools: [],
            messageTools: new Map(),
            collapsedSections: new Set(),
            expandedTools: new Set(),
            pendingClarify: null,
            clarifyInput: '',
            onClarifyInputChange: vi.fn(),
            onAnswerClarification: vi.fn(),
            onToggleSection: vi.fn(),
            onToggleToolExpand: vi.fn(),
            ...overrides,
          }}
          context={{ onQuickAction: vi.fn() }}
          composer={{
            input: '',
            editableRef: createRef(),
            mentionOpen: false,
            mentionItems: [],
            mentionIndex: 0,
            onSelectMention: vi.fn(),
            onMentionIndexChange: vi.fn(),
            onInput: vi.fn(),
            onKeyDown: vi.fn(),
            onPaste: vi.fn(),
            onSubmit: vi.fn(),
            onAbort: vi.fn(),
          }}
        />
      </I18nProvider>,
    );
  });
}

describe('ChatView worker history', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    vi.stubGlobal('canvasWorkspace', { pty: { getScrollback, kill } });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    getScrollback.mockReset();
    kill.mockReset();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('shares one poll with mounted cards and resumes after worker_send despite stale completions', async () => {
    getScrollback
      .mockResolvedValueOnce(snapshot('completed', 10))
      .mockResolvedValueOnce(snapshot('completed', 10))
      .mockResolvedValueOnce(snapshot('running', 20))
      .mockResolvedValueOnce(snapshot('completed', 10))
      .mockResolvedValue(snapshot('completed', 30));
    await render([message(dispatch)], { messageTools: new Map([[0, [dispatch]]]) });
    expect(host.querySelector('[data-worker-state="completed"]')).not.toBeNull();
    expect(trigger()?.textContent).toContain('Worker 1');
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(getScrollback).toHaveBeenCalledTimes(1);
    await render([message(dispatch)], { streamingTools: [send] });
    expect(trigger()?.textContent).not.toContain('Completed');
    await act(() => vi.advanceTimersByTimeAsync(800));
    expect(trigger()?.textContent).toContain('1 Running');
    await render([message(dispatch), message(send)]);
    await act(() => vi.advanceTimersByTimeAsync(800));
    expect(getScrollback).toHaveBeenCalledTimes(4);
    expect(host.querySelector('[data-worker-state="running"]')).not.toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(800));
    expect(trigger()?.textContent).toContain('Completed');
  });

  it('recovers offscreen history, shares detail refresh and retains the task after card unmount', async () => {
    getScrollback.mockResolvedValue(snapshot('running', 15));
    const history = [message(dispatch), message()];
    const hidden = { messageTools: new Map([[0, []]]) };
    await render(history, hidden);
    expect(host.querySelector('.chat-worker-card')).toBeNull();
    expect(getScrollback).toHaveBeenCalledWith('worker:job', 8000, 'workspace');
    act(() => trigger()?.click());
    expect(row()?.textContent).toContain('Check the diff');
    await act(async () =>
      host.querySelector<HTMLButtonElement>('.chat-worker-overview__details')?.click(),
    );
    expect(detail()?.textContent).toContain('Review changes');
    await render([message(dispatch)]);
    expect(host.querySelector('.chat-worker-card')).not.toBeNull();
    await render(history, hidden);
    expect(host.querySelector('.chat-worker-card')).toBeNull();
    expect(detail()?.textContent).toContain('Check the diff');
    getScrollback.mockResolvedValue(snapshot('completed', 16));
    await act(() => vi.advanceTimersByTimeAsync(800));
    expect(getScrollback).toHaveBeenCalledTimes(3);
    expect(detail()?.textContent).toContain('Old result');
    expect(trigger()?.textContent).toContain('Completed');
  });

  it('restores a send-only H5 conversation, reports loss and recovers on focus', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
    );
    getScrollback
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(snapshot('running', 21));
    await render([message({ ...send, args: undefined })]);
    expect(trigger()?.textContent).toContain('Unknown');
    await act(async () => window.dispatchEvent(new Event('focus')));
    act(() => trigger()?.click());
    expect(row()?.textContent).toContain('Review changes');
    await act(async () => row()?.click());
    expect(detail()?.textContent).toContain('Check the diff');
    await render([message()], { conversationKey: 'another', loading: true });
    expect(detail()).toBeNull();
    expect(trigger()).toBeNull();
  });

  it('refreshes repeated sends with turn-local IDs without polling duplicate history projections', async () => {
    getScrollback
      .mockResolvedValueOnce(snapshot('completed', 10))
      .mockResolvedValueOnce(snapshot('completed', 10))
      .mockResolvedValue(snapshot('needs_attention', 22));
    await render([message(dispatch), message(send)]);
    await act(() => vi.advanceTimersByTimeAsync(2000));
    await render([message(dispatch), message(send)], { messageTools: new Map([[1, [send]]]) });
    expect(getScrollback).toHaveBeenCalledTimes(2);
    await render([message(dispatch), message(send), message(send)]);
    expect(getScrollback).toHaveBeenCalledTimes(3);
    expect(trigger()?.textContent).toContain('1 needs input');
  });

  it('rejects snapshots belonging to another conversation and keeps unavailable workers visible', async () => {
    getScrollback.mockResolvedValue(snapshot('running', 22, 'other-session'));
    await render([message(dispatch)]);
    expect(trigger()?.textContent).toContain('Unknown');
    expect(host.querySelector('[data-worker-state="unavailable"]')).not.toBeNull();
    act(() => trigger()?.click());
    expect(row()?.textContent).not.toContain('Check the diff');
    await render([message(dispatch)], { conversationKey: 'other-session', sessionLoading: true });
    expect(trigger()).toBeNull();
    await render([message(dispatch)], { conversationKey: 'other-session' });
    expect(trigger()?.textContent).toContain('1 Running');
    expect(getScrollback).toHaveBeenCalledTimes(2);
  });

  it('isolates workspaces with the same session and worker IDs, including late responses', async () => {
    const pending = pendingRead();
    getScrollback
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(snapshot('completed', 40, 'session', { workspaceId: 'workspace' }))
      .mockResolvedValue(snapshot('running', 20, 'session', { workspaceId: 'second' }));
    await render([message(dispatch)]);
    await render([message(dispatch)], { workspaceId: 'second' });
    expect(getScrollback).toHaveBeenLastCalledWith('worker:job', 8000, 'second');
    expect(trigger()?.textContent).toContain('Unknown');
    await act(async () => pending.resolve(snapshot('completed', 50)));
    expect(host.textContent).not.toContain('Old result');
    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(trigger()?.textContent).toContain('1 Running');
    const foreign = {
      ...dispatch,
      result: JSON.stringify({
        workspaceId: 'workspace',
        ptySessionId: 'worker:job',
        dispatchId: 'job',
      }),
    };
    await render([message(foreign)], { workspaceId: 'second' });
    expect(trigger()).toBeNull();
    expect(getScrollback).toHaveBeenCalledTimes(3);
  });

  it('recovers automatically after losing a running worker without replaying its old status', async () => {
    getScrollback
      .mockResolvedValueOnce(snapshot('running', 12))
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValue(snapshot('completed', 18));
    await render([message(send)]);
    expect(trigger()?.textContent).toContain('1 Running');
    await act(() => vi.advanceTimersByTimeAsync(800));
    expect(trigger()?.textContent).toContain('Unknown');
    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(trigger()?.textContent).toContain('Completed');
    expect(getScrollback).toHaveBeenCalledTimes(3);
  });

  it('retries a synchronous read failure and ignores terminal snapshots from the prior run', async () => {
    const old = snapshot('exited', 9, 'session', { mode: 'terminal', finishedAt: 9 });
    getScrollback
      .mockResolvedValueOnce(old)
      .mockImplementationOnce(() => {
        throw new Error('bridge disconnected');
      })
      .mockResolvedValueOnce(snapshot('running', 24, 'session', { mode: 'terminal' }))
      .mockResolvedValueOnce(old)
      .mockResolvedValue(snapshot('exited', 30, 'session', { mode: 'terminal', finishedAt: 30 }));
    await render([message(dispatch)]);
    expect(trigger()?.textContent).toContain('Exited');
    await render([message(dispatch), message(send)]);
    expect(trigger()?.textContent).toContain('Unknown');
    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(trigger()?.textContent).toContain('1 Running');
    await act(() => vi.advanceTimersByTimeAsync(800));
    expect(trigger()?.textContent).toContain('1 Running');
    await act(() => vi.advanceTimersByTimeAsync(800));
    expect(trigger()?.textContent).toContain('Exited');
    expect(getScrollback).toHaveBeenCalledTimes(5);
  });

  it('keeps live progress ahead of historical reconnect errors and reports a real failure', async () => {
    getScrollback.mockResolvedValue(snapshot('running', 20, 'session', { error: 'Reconnecting' }));
    await render([message(dispatch)]);
    act(() => trigger()?.click());
    expect(row()?.textContent).toContain('Check the diff');
    expect(row()?.textContent).not.toContain('Reconnecting');
    await act(async () =>
      host.querySelector<HTMLButtonElement>('.chat-worker-overview__details')?.click(),
    );
    expect(detail()?.textContent).not.toContain('Reconnecting');
    getScrollback.mockResolvedValue(
      snapshot('running', 21, 'session', {
        error: 'Reconnecting',
        progressLines: [],
        summaryLine: 'Reading README',
      }),
    );
    await act(() => vi.advanceTimersByTimeAsync(800));
    expect(detail()?.textContent).toContain('Reading README');
    getScrollback.mockResolvedValue(snapshot('error', 22, 'session', { error: 'Process failed' }));
    await act(() => vi.advanceTimersByTimeAsync(800));
    expect(detail()?.textContent).toContain('Process failed');
    expect(host.querySelector('.chat-worker-card__failure')?.textContent).toContain(
      'Process failed',
    );
  });

  it('keeps polling until a snapshot confirms stop, including a failed read', async () => {
    getScrollback.mockResolvedValue(snapshot('running', 20));
    await render([message(dispatch)]);
    act(() => trigger()?.click());
    await act(async () =>
      host.querySelector<HTMLButtonElement>('.chat-worker-overview__row-stop')?.click(),
    );
    expect(kill).toHaveBeenCalledWith('worker:job');
    expect(row()?.textContent).toContain('Awaiting stop confirmation');
    expect(stopButton()?.disabled).toBe(true);
    expect(host.querySelector('[data-worker-state="running"]')).not.toBeNull();
    await act(async () =>
      host.querySelector<HTMLButtonElement>('.chat-worker-overview__details')?.click(),
    );
    expect(detail()?.textContent).toContain('Awaiting stop confirmation');
    getScrollback.mockRejectedValueOnce(new Error('offline'));
    await act(() => vi.advanceTimersByTimeAsync(800));
    expect(trigger()?.textContent).toContain('Unknown');
    expect(detail()?.textContent).not.toContain('Stopped');
    await act(() => vi.advanceTimersByTimeAsync(4200));
    expect(detail()?.textContent).toContain('Stop unconfirmed');
    getScrollback.mockResolvedValue(snapshot('stopped', 30));
    await act(() => vi.advanceTimersByTimeAsync(1800));
    expect(detail()?.textContent).toContain('Stopped');
    expect(detail()?.textContent).not.toContain('Stop unconfirmed');
    expect(host.querySelector('[data-worker-state="stopped"]')).not.toBeNull();
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it('allows retry after a failed stop and respects a completion that won the race', async () => {
    getScrollback.mockResolvedValue(snapshot('running', 20));
    kill.mockImplementationOnce(() => {
      throw new Error('unavailable');
    });
    await render([message(dispatch)]);
    await act(async () => stopButton()?.click());
    expect(host.textContent).toContain('Stop request failed');
    expect(stopButton()?.disabled).toBe(false);
    expect(trigger()?.textContent).toContain('1 Running');
    await act(async () => stopButton()?.click());
    expect(host.textContent).toContain('Awaiting stop confirmation');
    expect(kill).toHaveBeenCalledTimes(2);
    getScrollback.mockResolvedValue(snapshot('completed', 30));
    await act(() => vi.advanceTimersByTimeAsync(8000));
    expect(trigger()?.textContent).toContain('Completed');
    expect(host.textContent).not.toContain('Stopped');
    expect(host.querySelector('.chat-worker-stop-notice')).toBeNull();
  });

  it('ignores late reads after a new send or a session switch and never polls ordinary tools', async () => {
    const old = pendingRead();
    getScrollback.mockReturnValueOnce(old.promise).mockResolvedValue(snapshot('running', 20));
    await render([message(dispatch)]);
    await render([message(dispatch), message({ ...send, result: undefined })]);
    await act(async () => old.resolve(snapshot('completed', 10)));
    expect(trigger()?.textContent).toContain('1 Running');
    const pending = pendingRead();
    getScrollback.mockReturnValueOnce(pending.promise);
    await act(() => vi.advanceTimersByTimeAsync(800));
    await render([message({ ...dispatch, name: 'bash' })], { conversationKey: 'other' });
    await act(async () => pending.resolve(snapshot('completed', 30)));
    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(trigger()).toBeNull();
    expect(getScrollback).toHaveBeenCalledTimes(3);
  });
});
