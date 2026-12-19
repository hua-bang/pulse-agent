// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { type QueueOutcome, useChatRunQueue } from './useChatRunQueue';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let latest: ReturnType<typeof useChatRunQueue> | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  latest = null;
  vi.useRealTimers();
});

async function mount(options: {
  loading: boolean;
  sendMessage: (
    text: string,
    context?: { scope?: string },
  ) => Promise<QueueOutcome>;
  verifyDelivery?: (runId: string) => Promise<boolean>;
  sessionId?: string;
  scopeKey?: string;
  abort?: () => Promise<boolean>;
}) {
  const Probe = () => {
    latest = useChatRunQueue({
      scopeKey: options.scopeKey ?? 'persistent-scope',
      loading: options.loading,
      busyElsewhere: false,
      abort: options.abort ?? vi.fn(async () => true),
      getConversationSessionId: () => options.sessionId ?? 'conversation-1',
      verifyDelivery: options.verifyDelivery,
      sendMessage: options.sendMessage as never,
    });
    return null;
  };
  if (root) act(() => root?.unmount());
  host?.remove();
  host = document.createElement('div');
  root = createRoot(host);
  await act(async () => root?.render(<Probe />));
}

describe('useChatRunQueue', () => {
  it('survives owner remount and retries until ordinary send accepts it', async () => {
    vi.useFakeTimers();
    await mount({ loading: true, sendMessage: vi.fn(async () => 'accepted' as const) });
    await act(async () => {
      await latest?.submitRunInput('follow-up', 'next', { scope: 'selected_nodes' });
    });
    act(() => root?.unmount());
    root = null;
    host?.remove();

    const sendMessage = vi.fn()
      .mockResolvedValueOnce('blocked')
      .mockResolvedValueOnce('accepted');
    await mount({ loading: false, sendMessage });
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith('next', expect.objectContaining({
      scope: 'selected_nodes',
      expectedConversationSessionId: 'conversation-1',
    }));

    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it('rejects steer without clearing the draft when Stop cannot be delivered', async () => {
    const sendMessage = vi.fn(async () => 'accepted' as const);
    await mount({
      scopeKey: 'abort-failure-scope',
      loading: true,
      sendMessage,
      abort: vi.fn(async () => false),
    });

    await act(async () => {
      await expect(latest?.submitRunInput('steer', 'keep this draft')).resolves.toBe(false);
    });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('keeps a failed send without retrying it forever', async () => {
    vi.useFakeTimers();
    const scopeKey = 'terminal-failure-scope';
    await mount({ scopeKey, loading: true, sendMessage: vi.fn(async () => 'accepted' as const) });
    await act(async () => { await latest?.submitRunInput('follow-up', 'fails once'); });
    act(() => root?.unmount());
    root = null;
    host?.remove();

    const sendMessage = vi.fn(async () => 'failed' as const);
    await mount({ scopeKey, loading: false, sendMessage });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(latest?.queuedInputs[0]).toMatchObject({ text: 'fails once', status: 'failed' });
  });

  it('exposes queued rows that can be steered or removed', async () => {
    const abort = vi.fn(async () => true);
    await mount({
      scopeKey: 'queue-actions-scope',
      loading: true,
      sendMessage: vi.fn(async () => 'accepted' as const),
      abort,
    });
    await act(async () => {
      await latest?.submitRunInput('follow-up', 'first');
      await latest?.submitRunInput('follow-up', 'second');
    });
    const firstId = latest?.queuedInputs[0]?.id;
    const secondId = latest?.queuedInputs[1]?.id;
    expect(firstId).toBeTypeOf('number');
    expect(secondId).toBeTypeOf('number');

    await act(async () => { await latest?.steerQueuedInput(secondId!); });
    expect(abort).toHaveBeenCalledOnce();
    expect(latest?.queuedInputs.map(input => input.text)).toEqual(['second', 'first']);

    act(() => latest?.removeQueuedInput(firstId!));
    expect(latest?.queuedInputs.map(input => input.text)).toEqual(['second']);
  });

  it.each([true, false])('holds every row when completion precedes Stop acknowledgement (%s)', async confirmed => {
    const scopeKey = 'stop-' + confirmed;
    const sendMessage = vi.fn(async () => 'accepted' as const);
    let finish!: (value: boolean) => void;
    const abort = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve; }));
    await mount({ scopeKey, loading: true, sendMessage, abort });
    let request!: Promise<boolean>;
    await act(async () => {
      await latest!.submitRunInput('follow-up', '  one\n', { scope: 'selected_nodes' });
      await latest!.submitRunInput('follow-up', 'two');
      request = latest!.abortAndHoldQueue();
      expect(await latest!.abortAndHoldQueue()).toBe(false);
    });
    await mount({ scopeKey, loading: false, sendMessage });
    expect(sendMessage).not.toHaveBeenCalled();
    await act(async () => { finish(confirmed); await request; });
    expect(abort).toHaveBeenCalledOnce();
    expect(latest!.queuedInputs.map(row => row.status)).toEqual(['held', 'held']);
    const retry = latest!.queuedInputs[0].retry!;
    await act(async () => { await Promise.all([retry('  one\n'), retry('  one\n')]); });
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(sendMessage).toHaveBeenCalledWith('  one\n', {
      scope: 'selected_nodes', expectedConversationSessionId: 'conversation-1',
    });
    expect(latest!.queuedInputs.map(row => row.text)).toEqual(['two']);
  });

  it('checks uncertain delivery by run id without reposting or advancing the next row', async () => {
    const scopeKey = 'lost-response';
    const sendMessage = vi.fn(async () => ({ unknown: 'trace-a' }));
    const verifyDelivery = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await mount({ scopeKey, loading: true, sendMessage });
    await act(async () => {
      await latest!.submitRunInput('follow-up', 'same');
      await latest!.submitRunInput('follow-up', 'same');
    });
    await mount({ scopeKey, loading: false, sendMessage, verifyDelivery });
    expect(latest!.queuedInputs.map(row => row.status)).toEqual(['unknown', 'held']);
    expect(latest!.queuedInputs.every(row => !row.retry)).toBe(true);
    const verify = latest!.queuedInputs[0].verify!;
    await act(async () => { await Promise.all([verify(), verify()]); });
    expect(verifyDelivery).toHaveBeenCalledOnce();
    expect(verifyDelivery).toHaveBeenCalledWith('trace-a');
    await mount({ scopeKey, sessionId: 'different', loading: false, sendMessage });
    expect(latest!.queuedInputs).toEqual([]);
    await mount({ scopeKey, loading: false, sendMessage, verifyDelivery });
    await act(async () => { await latest!.queuedInputs[0].verify!(); });
    expect(latest!.queuedInputs.map(row => row.status)).toEqual(['held']);
    expect(sendMessage).toHaveBeenCalledOnce();
  });

  it('sends the steered item first and preserves FIFO for the others', async () => {
    const scopeKey = 'steer-fifo';
    const sendMessage = vi.fn(async () => 'accepted' as const);
    await mount({ scopeKey, loading: true, sendMessage });
    await act(async () => {
      for (const text of ['one', 'two', 'three']) await latest!.submitRunInput('follow-up', text);
    });
    await act(async () => { await latest!.steerQueuedInput(latest!.queuedInputs[2].id); });
    await mount({ scopeKey, loading: false, sendMessage });
    expect(sendMessage.mock.calls.map(args => (args as unknown[])[0])).toEqual(['three', 'one', 'two']);
  });
});
