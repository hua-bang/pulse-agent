// @vitest-environment happy-dom
import {
  encodeStructuredWorkerSnapshot,
  type StructuredWorkerSnapshot,
} from '@pulse-coder/canvas-agent-tools/worker-dispatch';
import { act, createRef, useEffect, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../../../i18n';
import type { AgentChatMessage, ToolCallStatus } from '../../../../../types';
import { ChatView } from '..';
import type { WorkerTerminalTarget } from '../../../../../shared/workerTerminalEvents';

function EmbeddedTerminal({ target }: { target: WorkerTerminalTarget }) {
  useEffect(() => {
    const sub =
      target.subscribe ??
      (target.attachMode === 'attach' ? window.canvasWorkspace?.pty?.subscribe : undefined);
    return sub?.(
      target.ptySessionId,
      () => {},
      () => {},
    );
  }, [target]);
  return <div data-terminal={target.ptySessionId} />;
}

vi.mock('../../../../../shared/dockPort', async (original) => ({
  ...(await original<typeof import('../../../../../shared/dockPort')>()),
  useDockWorkerTerminal: () => EmbeddedTerminal,
}));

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
    // Axis A preserves the last valid snapshot while Axis B syncs.
    expect(trigger()?.textContent).toContain('Completed');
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

  it('recovers automatically after losing a running worker without overwriting Axis A state', async () => {
    getScrollback
      .mockResolvedValueOnce(snapshot('running', 12))
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValue(snapshot('completed', 18));
    await render([message(send)]);
    expect(trigger()?.textContent).toContain('1 Running');
    await act(() => vi.advanceTimersByTimeAsync(800));
    expect(trigger()?.textContent).toContain('1 Running');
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
    expect(trigger()?.textContent).toContain('Exited');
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
    expect(kill).toHaveBeenCalledWith('worker:job', undefined, 'workspace');
    expect(row()?.textContent).toContain('Awaiting stop confirmation');
    expect(stopButton()?.disabled).toBe(true);
    expect(host.querySelector('[data-worker-state="running"]')).not.toBeNull();
    await act(async () =>
      host.querySelector<HTMLButtonElement>('.chat-worker-overview__details')?.click(),
    );
    expect(detail()?.textContent).toContain('Awaiting stop confirmation');
    getScrollback.mockRejectedValueOnce(new Error('offline'));
    await act(() => vi.advanceTimersByTimeAsync(800));
    expect(trigger()?.textContent).toContain('1 Running');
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

  describe('H5 Agent worker actions', () => {
    const submitWorkerInput = vi.fn();
    const subscribe = vi.fn();
    const live = () =>
      snapshot('idle', 10, 'session', {
        mode: 'terminal',
        workspaceId: 'workspace',
        codexSessionId: 'codex-thread',
      });

    beforeEach(() => {
      vi.stubGlobal('innerWidth', 390);
      Object.assign(document.documentElement.dataset, {
        pulseWeb: 'true',
        pulseH5Tab: 'chat',
        pulseH5Runtime: 'true',
      });
      Object.assign(window.canvasWorkspace.pty, {
        submitWorkerInput,
        subscribe,
        getCwd: async () => ({ ok: true }),
      });
      getScrollback.mockResolvedValue(live());
    });

    afterEach(() => {
      delete document.documentElement.dataset.pulseWeb;
      delete document.documentElement.dataset.pulseH5Tab;
      delete document.documentElement.dataset.pulseH5Runtime;
      submitWorkerInput.mockReset();
      subscribe.mockReset();
    });

    const click = async (selector: string) => {
      const button = document.querySelector<HTMLButtonElement>(selector);
      expect(button).toBeTruthy();
      await act(async () => button!.click());
    };

    async function compose() {
      await render([message(dispatch)]);
      await click('.chat-worker-card__header');
      const input = detail()!.querySelector('textarea')!;
      expect(input.value).toBe('');
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
          input,
          'check',
        );
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      return input;
    }

    it('keeps the follow-up on unknown delivery, with no automatic second write', async () => {
      submitWorkerInput.mockResolvedValue('unknown');
      const input = await compose();
      await click('.h5-worker .ui-btn--primary');
      expect(submitWorkerInput).toHaveBeenCalledWith(
        'worker:job',
        'check\r',
        expect.objectContaining({ mode: 'terminal' }),
        'followup',
        'workspace',
      );
      expect(detail()?.textContent).toContain('Delivery unknown');
      expect(input.value).toBe('check');
      await click('.h5-worker header button');
      await click('.chat-worker-card__header');
      await act(() => vi.advanceTimersByTimeAsync(7000));
      expect(detail()?.querySelector('textarea')?.value).toBe('check');
      expect(submitWorkerInput).toHaveBeenCalledTimes(1);
    });

    it('clears the composer immediately on accepted follow-up without inserting a second enter', async () => {
      getScrollback.mockResolvedValue(
        snapshot('completed', 10, 'session', {
          workspaceId: 'workspace',
          codexSessionId: 'thread',
        }),
      );
      submitWorkerInput.mockResolvedValue('accepted');
      const input = await compose();
      await click('.h5-worker .ui-btn--primary');
      expect(submitWorkerInput).toHaveBeenCalledExactlyOnceWith(
        'worker:job',
        'check',
        expect.objectContaining({ mode: 'structured' }),
        'followup',
        'workspace',
      );
      expect(detail()?.textContent).not.toContain('Host received input');
      expect(input.value).toBe('');
      expect(input.readOnly).toBe(false);
    });

    it.each([390, 1280])(
      'does not write or attach in a read-only context at %i px',
      async (width) => {
        vi.stubGlobal('innerWidth', width);
        if (width > 768) {
          delete document.documentElement.dataset.pulseH5Tab;
          Object.assign(window.canvasWorkspace.pty, { workerRuntime: false });
        }
        delete document.documentElement.dataset.pulseH5Runtime;
        await render([message(dispatch)]);
        await click('.chat-worker-card__header');
        expect(detail()?.textContent).toContain('Read only');
        expect(detail()?.querySelector('textarea')).toBeNull();
        await click('.h5-worker [role=tab]:last-child');
        expect(subscribe).not.toHaveBeenCalled();
        expect(submitWorkerInput).not.toHaveBeenCalled();
      },
    );

    it('keeps raw dispatch data available below a compact task summary', async () => {
      await render([message(dispatch)]);
      expect(host.querySelector('.chat-tool-call-name')).toBeNull();
      await click('.chat-tool-calls--collapsed');
      expect(host.querySelector('.chat-tool-call-name')?.textContent).toBe('worker_dispatch');
      await click('.chat-tool-calls-section-header');
      expect(host.querySelector('.chat-worker-card__header')).toBeTruthy();
    });

    it('shows interactive Worker progress as a collapsed phase summary', async () => {
      getScrollback.mockResolvedValue(
        snapshot('running', 10, 'session', {
          mode: 'terminal',
          interactive: true,
          steps: [
            { id: 'tool', kind: 'tool', toolName: 'bash', detail: 'git status --short', status: 'done' },
            { id: 'done', kind: 'note', detail: 'Read-only check started', status: 'done' },
          ],
        }),
      );
      await render([message(dispatch)]);
      await click('.chat-worker-card__header');
      const steps = detail()?.querySelector<HTMLDetailsElement>(
        '.h5-worker-scroll .h5-worker-steps',
      );
      expect(detail()?.querySelector('.h5-worker-progress')?.textContent).toContain('Working');
      expect(steps).not.toBeNull();
      expect(steps?.open).toBe(false);
      expect(steps?.textContent).toContain('Show 2 tool steps');
      await act(async () =>
        steps?.querySelector('summary')?.dispatchEvent(new MouseEvent('click', { bubbles: true })),
      );
      expect(steps?.open).toBe(true);
      expect(steps?.textContent).toContain('Inspect Git changes');
    });

    it('renders the reported dialogue once and clears the composer immediately on accepted send', async () => {
      const identity = {
        interactive: true,
        mode: 'terminal',
        workspaceId: 'workspace',
        codexSessionId: 'codex-thread',
      } as const;
      getScrollback.mockResolvedValue(snapshot('idle', 10, 'session', identity));
      submitWorkerInput.mockResolvedValue('accepted');
      const input = await compose();
      await click('.h5-worker .ui-btn--primary');
      expect(input.value).toBe('');
      expect(input.readOnly).toBe(false);
      getScrollback.mockResolvedValue(
        snapshot('idle', 20, 'session', {
          ...identity,
          steps: [
            { id: '1', kind: 'followup', speaker: 'user', detail: 'check', status: 'done' },
            {
              id: '2',
              kind: 'note',
              speaker: 'assistant',
              detail: 'All checks passed',
              status: 'done',
            },
          ],
          finalResult: 'All checks passed',
        }),
      );
      await act(() => vi.advanceTimersByTimeAsync(500));
      expect(detail()?.querySelectorAll('.h5-worker-result')).toHaveLength(1);
      expect(detail()?.textContent).toContain('All checks passed');
      expect(input.value).toBe('');
      expect(input.readOnly).toBe(false);
    });

    it('rejects a changed CLI binding before writing', async () => {
      const input = await compose();
      getScrollback.mockResolvedValue(
        snapshot('idle', 11, 'session', {
          mode: 'terminal',
          workspaceId: 'workspace',
          codexSessionId: 'other',
        }),
      );
      await click('.h5-worker .ui-btn--primary');
      expect(submitWorkerInput).not.toHaveBeenCalled();
      expect(input.value).toBe('check');
      expect(detail()?.textContent).toContain('Could not send');
    });

    it.each(['native', 'web'])(
      'shares one terminal across all three %s desktop views',
      async (hostType) => {
        vi.stubGlobal('innerWidth', 1280);
        if (hostType === 'native') delete document.documentElement.dataset.pulseWeb;
        delete document.documentElement.dataset.pulseH5Tab;
        delete document.documentElement.dataset.pulseH5Runtime;
        const detach = vi.fn();
        const spawn = vi.fn();
        Object.assign(window.canvasWorkspace.pty, { workerRuntime: true, spawn });
        subscribe.mockClear().mockReturnValue(detach);
        const input = await compose();
        expect(detail()?.querySelectorAll('[role=tab]')).toHaveLength(3);
        for (const index of [3, 1, 2, 3, 1]) {
          await click(`.h5-worker [role=tab]:nth-child(${index})`);
          expect(detail()?.getAttribute('data-view')).toBe(
            ['chat', 'terminal', 'split'][index - 1],
          );
          expect(detail()?.querySelector<HTMLTextAreaElement>('textarea')).toBe(input);
          expect(input.value).toBe('check');
        }
        expect(subscribe).toHaveBeenCalledTimes(1);
        expect(spawn).not.toHaveBeenCalled();
        expect(detach).not.toHaveBeenCalled();
        await click('.h5-worker header button');
        expect(detach).toHaveBeenCalledTimes(1);
        expect(kill).not.toHaveBeenCalled();
      },
    );

    it('switches views of one live Worker without starting another terminal or losing the draft', async () => {
      const detach = vi.fn();
      subscribe.mockReturnValue(detach);
      await compose();
      expect(subscribe).not.toHaveBeenCalled();
      for (let i = 0; i < 3; i++) {
        await click('.h5-worker [role=tab]:nth-child(2)');
        expect(detail()?.querySelector('[data-terminal="worker:job"]')).toBeTruthy();
        await click('.h5-worker [role=tab]:first-child');
        expect(detail()?.querySelector('textarea')?.value).toBe('check');
      }
      expect(subscribe).toHaveBeenCalledTimes(1);
      expect(detach).not.toHaveBeenCalled();
      await click('.h5-worker header button');
      expect(detach).toHaveBeenCalledTimes(1);
      expect(kill).not.toHaveBeenCalled();
    });

    it('requires co-located inline takeover confirmation before any structured Worker transition', async () => {
      getScrollback.mockResolvedValue(
        snapshot('error', 10, 'session', {
          workspaceId: 'workspace',
          codexSessionId: 'thread',
        }),
      );
      await render([message(dispatch)]);
      await click('.chat-worker-card__header');
      await click('.h5-worker [role=tab]:nth-child(2)');
      expect(detail()?.querySelector('[data-terminal]')).toBeNull();
      await click('.h5-worker-terminal .ui-btn--secondary');
      expect(detail()?.querySelector('.h5-worker-takeover-confirm')).not.toBeNull();
      expect(detail()?.querySelector('[data-terminal]')).toBeNull();
      await click('.h5-worker-terminal .h5-worker-takeover-confirm .ui-btn--secondary');
      expect(detail()?.querySelector('.h5-worker-takeover-confirm')).toBeNull();
      expect(detail()?.querySelector('[data-terminal]')).toBeNull();
    });

    it('does not open an unbound worker or stop without confirmation', async () => {
      getScrollback.mockResolvedValue(snapshot('running', 10));
      await render([message(dispatch)]);
      await click('.chat-worker-card__header');
      expect(detail()?.textContent).toContain('Waiting for session binding');
      await click('.h5-worker header [aria-expanded]');
      await click('.h5-worker-options .ui-btn--danger');
      expect(kill).not.toHaveBeenCalled();
      await click('.h5-worker footer .ui-btn--secondary');
      expect(kill).not.toHaveBeenCalled();
    });

    it('shows exited feedback and a clear action when a failed draft cannot be sent', async () => {
      const input = await compose();
      getScrollback.mockResolvedValue(
        snapshot('exited', 20, 'session', {
          mode: 'terminal',
          interactive: true,
          workspaceId: 'workspace',
          finishedAt: 20,
        }),
      );
      await click('.h5-worker .ui-btn--primary');
      expect(input.value).toBe('check');
      expect(detail()?.textContent).toContain('Terminal process has exited');
      await click('.h5-worker footer .ui-btn--secondary');
      expect(detail()?.querySelector('textarea')).toBeNull();
    });

    it('sends approval with kind=approval and renders contextualized prompt without transcript wipe', async () => {
      getScrollback.mockResolvedValue(
        snapshot('needs_attention', 10, 'session', {
          mode: 'terminal',
          interactive: true,
          workspaceId: 'workspace',
          codexSessionId: 'codex-thread',
          attentionPrompt: 'Allow command pnpm test?',
          steps: [
            { id: '1', kind: 'text', speaker: 'assistant', detail: 'Ready to run tests', status: 'done' },
          ],
        }),
      );
      submitWorkerInput.mockResolvedValue('accepted');
      await render([message(dispatch)]);
      await click('.chat-worker-card__header');
      expect(detail()?.querySelector('.h5-worker-approval__context')?.textContent).toContain(
        'Allow command pnpm test?',
      );
      await click('.h5-worker-approval__actions .ui-btn--primary');
      expect(submitWorkerInput).toHaveBeenCalledWith(
        'worker:job',
        'y\r',
        expect.objectContaining({ mode: 'terminal' }),
        'approval',
        'workspace',
      );
      // Transcript remains mounted after approval without wiping to unknown.
      expect(detail()?.textContent).toContain('Ready to run tests');
    });

    it('shows persistent status strip across views and Taken over badge on card', async () => {
      getScrollback.mockResolvedValue(
        snapshot('running', 10, 'session', {
          mode: 'terminal',
          interactive: true,
          workspaceId: 'workspace',
          controlOwner: 'user',
        }),
      );
      await render([message(dispatch)]);
      expect(host.querySelector('.chat-worker-card__taken-over')?.textContent).toBe('Taken over');
      await click('.chat-worker-card__header');
      expect(detail()?.querySelector('.h5-worker-status-strip')?.textContent).toContain(
        'Taken over by you',
      );
      // Switch to terminal view: persistent top strip stays visible.
      await click('.h5-worker [role=tab]:nth-child(2)');
      expect(detail()?.querySelector('.h5-worker-status-strip')?.textContent).toContain(
        'Taken over by you',
      );
    });

    it('shows blocked deniedActions CTA and switches to inline takeover confirmation', async () => {
      getScrollback.mockResolvedValue(
        snapshot('needs_attention', 10, 'session', {
          mode: 'structured',
          workspaceId: 'workspace',
          codexSessionId: 'thread',
          deniedActions: ['bash: rm -rf'],
        }),
      );
      await render([message(dispatch)]);
      await click('.chat-worker-card__header');
      expect(detail()?.querySelector('.h5-worker-blocked-bar')?.textContent).toContain(
        'bash: rm -rf',
      );
      await click('.h5-worker-blocked-bar .ui-btn--secondary');
      expect(detail()?.getAttribute('data-view')).toBe('terminal');
      expect(detail()?.querySelector('.h5-worker-takeover-confirm')).not.toBeNull();
    });

    it('clears structured composer immediately and prunes local receipts when monotonic stepSeq advances', async () => {
      getScrollback.mockResolvedValue(
        snapshot('completed', 10, 'session', {
          mode: 'structured',
          workspaceId: 'workspace',
          codexSessionId: 'thread',
          stepSeq: 5,
        }),
      );
      submitWorkerInput.mockResolvedValue('accepted');
      const input = await compose();
      await click('.h5-worker .ui-btn--primary');
      expect(input.value).toBe('');
      expect(input.readOnly).toBe(false);
      getScrollback.mockResolvedValue(
        snapshot('running', 20, 'session', {
          mode: 'structured',
          workspaceId: 'workspace',
          codexSessionId: 'thread',
          stepSeq: 6,
          steps: [{ id: 's6', kind: 'text', speaker: 'assistant', detail: 'Working on it', status: 'done' }],
        }),
      );
      await act(() => vi.advanceTimersByTimeAsync(500));
      expect(input.value).toBe('');
      expect(input.readOnly).toBe(false);
    });

    it('shows captured terminal output snapshot and one-tap Resume session when an interactive terminal has exited', async () => {
      getScrollback.mockResolvedValue(
        snapshot('completed', 20, 'session', {
          mode: 'terminal',
          interactive: true,
          workspaceId: 'workspace',
          codexSessionId: 'codex-thread-99',
          finishedAt: 100,
          logLines: ['step 1: checked timeline', 'step 2: all 4 accounts verified'],
        }),
      );
      await render([message(dispatch)]);
      await click('.chat-worker-card__header');
      await click('.h5-worker [role=tab]:last-child');
      expect(detail()?.querySelector('.h5-worker-terminal-snapshot__body')?.textContent).toContain(
        'step 2: all 4 accounts verified',
      );
      const resumeBtn = Array.from(detail()?.querySelectorAll('button') ?? []).find((btn) =>
        /Resume session|恢复终端会话/.test(btn.textContent ?? ''),
      );
      expect(resumeBtn).toBeTruthy();
      await act(async () => {
        resumeBtn?.click();
      });
      // One-tap resume spawns directly without requiring takeover confirmation.
      expect(detail()?.querySelector('.h5-worker-takeover-confirm')).toBeNull();
    });
  });
});
