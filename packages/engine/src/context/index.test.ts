import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from '../shared/types';

const { summarizeMessagesMock } = vi.hoisted(() => ({
  summarizeMessagesMock: vi.fn(),
}));

vi.mock('../ai', () => ({
  summarizeMessages: summarizeMessagesMock,
}));

import { maybeCompactContext } from './index';

const longContext = (): Context => ({
  messages: Array.from({ length: 8 }, (_unused, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `turn ${index} ${'x'.repeat(400)}`,
  })) as Context['messages'],
});

describe('maybeCompactContext abort', () => {
  beforeEach(() => {
    summarizeMessagesMock.mockReset();
  });

  it('forwards the abort signal to the summarizer', async () => {
    const controller = new AbortController();
    summarizeMessagesMock.mockResolvedValue('short');

    await maybeCompactContext(longContext(), { force: true, abortSignal: controller.signal });

    expect(summarizeMessagesMock).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({ abortSignal: controller.signal }),
    );
  });

  it('scales the summary output cap with the context window', async () => {
    summarizeMessagesMock.mockResolvedValue('short');

    await maybeCompactContext(longContext(), { force: true, contextWindowTokens: 64_000 });
    await maybeCompactContext(longContext(), { force: true, contextWindowTokens: 200_000 });
    await maybeCompactContext(longContext(), { force: true, contextWindowTokens: 1_050_000 });
    await maybeCompactContext(longContext(), { force: true, contextWindowTokens: 8_000 });

    expect(summarizeMessagesMock.mock.calls.map(([, options]) => options.maxOutputTokens)).toEqual([4000, 6000, 8000, 2000]);
  });

  it('keeps history instead of the prune fallback when stopped mid-summary', async () => {
    const controller = new AbortController();
    summarizeMessagesMock.mockImplementation(async () => {
      controller.abort();
      throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
    });

    const result = await maybeCompactContext(longContext(), {
      force: true,
      abortSignal: controller.signal,
    });

    expect(result).toEqual({ didCompact: false, reason: 'aborted' });
  });

  it('discards a summary that resolves after the stop', async () => {
    const controller = new AbortController();
    summarizeMessagesMock.mockImplementation(async () => {
      controller.abort();
      return 'short';
    });

    const result = await maybeCompactContext(longContext(), {
      force: true,
      abortSignal: controller.signal,
    });

    expect(result).toEqual({ didCompact: false, reason: 'aborted' });
  });

  it('skips summarization when already aborted', async () => {
    const controller = new AbortController();
    controller.abort();

    const result = await maybeCompactContext(longContext(), {
      force: true,
      abortSignal: controller.signal,
    });

    expect(result.didCompact).toBe(false);
    expect(summarizeMessagesMock).not.toHaveBeenCalled();
  });
});

describe('estimateTokens memoization', () => {
  it('recomputes when message content or part fields change in place', async () => {
    const { estimateTokens } = await import('./estimate.js');
    const stringMsg: any = { role: 'user', content: 'hello' };
    const part: any = { type: 'text', text: 'short' };
    const arrayMsg: any = { role: 'assistant', content: [part] };

    const initial = estimateTokens([stringMsg, arrayMsg]);
    expect(estimateTokens([stringMsg, arrayMsg])).toBe(initial);

    stringMsg.content = 'x'.repeat(400);
    const afterStringMutation = estimateTokens([stringMsg, arrayMsg]);
    expect(afterStringMutation).toBeGreaterThan(initial + 80);

    part.text = 'y'.repeat(400);
    const afterPartMutation = estimateTokens([stringMsg, arrayMsg]);
    expect(afterPartMutation).toBeGreaterThan(afterStringMutation + 80);
  });
});
