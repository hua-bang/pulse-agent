// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../../../i18n';
import { useChatComposerInput } from '../useChatComposerInput';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Hook = ReturnType<typeof useChatComposerInput>;

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let latest: Hook | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  latest = null;
  vi.restoreAllMocks();
});

async function mount(options: {
  onSubmit: (text: string) => Promise<boolean>;
  isSubmitBlocked: () => boolean;
  onSubmitDuringRun?: (mode: 'steer' | 'follow-up', text: string) => Promise<boolean>;
  isRunning?: () => boolean;
}): Promise<void> {
  const Probe = () => {
    latest = useChatComposerInput({
      agentScope: { kind: 'global' },
      onSubmit: options.onSubmit,
      onSubmitDuringRun: options.onSubmitDuringRun,
      isSubmitBlocked: options.isSubmitBlocked,
      isRunning: options.isRunning,
    });
    return null;
  };

  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <I18nProvider>
        <Probe />
      </I18nProvider>,
    );
  });
}

/** Minimal stand-in for the composer's Enter keydown. */
function enterKeyEvent() {
  return {
    key: 'Enter',
    shiftKey: false,
    preventDefault: vi.fn(),
    nativeEvent: {},
    currentTarget: document.createElement('div'),
  } as never;
}

describe('composer submit veto', () => {
  it('keeps Enter available for H5 line breaks, including during a run', async () => {
    const onSubmit = vi.fn(async () => true);
    const onSubmitDuringRun = vi.fn(async () => true);
    let running = false;
    const data = document.documentElement.dataset;
    const previous = data.pulseWeb;
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(390);
    try {
      data.pulseWeb = 'true';
      await mount({ onSubmit, onSubmitDuringRun, isSubmitBlocked: () => false, isRunning: () => running });
      for (running of [false, true]) {
        const event: React.KeyboardEvent = enterKeyEvent();
        await act(async () => latest!.handleKeyDown(event));
        expect(event.preventDefault).not.toHaveBeenCalled();
      }
      expect(onSubmitDuringRun).not.toHaveBeenCalled();
      expect(onSubmit).not.toHaveBeenCalled();
      running = false;
      data.pulseWeb = 'false';
      await act(async () => latest!.handleKeyDown(enterKeyEvent()));
      expect(onSubmit).toHaveBeenCalledOnce();
    } finally {
      if (previous === undefined) delete data.pulseWeb;
      else data.pulseWeb = previous;
    }
  });

  it('blocks BOTH submit paths while the veto is up', async () => {
    const onSubmit = vi.fn(async () => true);
    let blocked = true;
    await mount({ onSubmit, isSubmitBlocked: () => blocked });

    // Send button.
    await act(async () => { await latest!.submitCurrentInput(); });
    expect(onSubmit).not.toHaveBeenCalled();

    // Enter key — a separate path into submitCurrentInput, which is exactly
    // why the veto lives inside the hook rather than in a caller's handler.
    await act(async () => { latest!.handleKeyDown(enterKeyEvent()); });
    expect(onSubmit).not.toHaveBeenCalled();

    // ...and sends again once the thread has finished loading.
    blocked = false;
    await act(async () => { await latest!.submitCurrentInput(); });
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('reports the send as not-sent so the draft survives', async () => {
    const onSubmit = vi.fn(async () => true);
    await mount({ onSubmit, isSubmitBlocked: () => true });

    let sent: boolean | undefined;
    await act(async () => { sent = await latest!.submitCurrentInput(); });

    expect(sent).toBe(false);
  });

  it('accepts only one run-input submission while delivery is pending', async () => {
    let resolveDelivery!: (value: boolean) => void;
    const onSubmitDuringRun = vi.fn(() => new Promise<boolean>((resolve) => {
      resolveDelivery = resolve;
    }));
    await mount({ onSubmit: vi.fn(), isSubmitBlocked: () => false, onSubmitDuringRun });
    act(() => latest?.replaceInput('continue'));

    let first!: Promise<boolean>;
    let second!: Promise<boolean>;
    act(() => {
      first = latest!.submitCurrentInputDuringRun('follow-up');
      second = latest!.submitCurrentInputDuringRun('follow-up');
    });
    expect(onSubmitDuringRun).toHaveBeenCalledOnce();
    expect(await second).toBe(false);
    await act(async () => { resolveDelivery(true); await first; });
    expect(latest?.runInputSubmitting).toBe(false);
  });

  it('queues the draft on Enter while a turn runs, honoring the veto', async () => {
    const onSubmit = vi.fn(async () => true);
    const onSubmitDuringRun = vi.fn(async () => true);
    let blocked = true;
    await mount({ onSubmit, isSubmitBlocked: () => blocked, onSubmitDuringRun, isRunning: () => true });
    act(() => latest?.replaceInput('next step'));

    await act(async () => { latest!.handleKeyDown(enterKeyEvent()); });
    expect(onSubmitDuringRun).not.toHaveBeenCalled();
    expect(await latest!.submitCurrentInputDuringRun('follow-up')).toBe(false);
    expect(onSubmitDuringRun).not.toHaveBeenCalled();

    blocked = false;
    await act(async () => { latest!.handleKeyDown(enterKeyEvent()); });
    expect(onSubmitDuringRun).toHaveBeenCalledWith('follow-up', 'next step', undefined);
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
