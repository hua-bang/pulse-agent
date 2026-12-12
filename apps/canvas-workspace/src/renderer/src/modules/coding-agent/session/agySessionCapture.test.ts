import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgySessionsApi } from '../../../../../shared/api/agy-sessions';
import { startAgySessionCapture } from './agySessionCapture';

describe('startAgySessionCapture', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('prefers Plan B hook token even when Plan A disk diff reports ambiguity', async () => {
    const api: AgySessionsApi = {
      prepare: vi.fn(),
      findByToken: vi.fn()
        .mockResolvedValueOnce({ ok: true })
        .mockResolvedValueOnce({
          ok: true,
          session: { id: 'agy-conv-hook', source: 'hook' },
        }),
      detectNew: vi.fn().mockResolvedValue({ ok: true, ambiguous: true }),
    };
    const onCaptured = vi.fn();

    const handle = startAgySessionCapture({
      api,
      token: 'agy_tok_12345678',
      baseline: { sessionIds: ['old-1'] },
      launchStartedAt: 10_000,
      cwd: '/repo',
      workspaceId: 'ws-1',
      onCaptured,
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(onCaptured).not.toHaveBeenCalled();
    expect(api.detectNew).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(onCaptured).toHaveBeenCalledWith('agy-conv-hook');
    // Once Plan A reported ambiguous, it is disabled while Plan B continues.
    expect(api.detectNew).toHaveBeenCalledTimes(1);
    handle.cancel();
  });

  it('falls back to Plan A disk diff when the SessionStart hook did not fire', async () => {
    const api: AgySessionsApi = {
      prepare: vi.fn(),
      findByToken: vi.fn().mockResolvedValue({ ok: true }),
      detectNew: vi.fn().mockResolvedValue({
        ok: true,
        session: { id: 'agy-conv-disk', source: 'last-cache' },
      }),
    };
    const onCaptured = vi.fn();

    const handle = startAgySessionCapture({
      api,
      token: 'agy_tok_fallback',
      baseline: { sessionIds: ['old-1'], lastConversationId: 'old-1' },
      launchStartedAt: 20_000,
      cwd: '/repo',
      onCaptured,
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(onCaptured).toHaveBeenCalledWith('agy-conv-disk');
    handle.cancel();
  });

  it('captures immediately via checkOnce() on PTY exit before the next poll tick', async () => {
    const api: AgySessionsApi = {
      prepare: vi.fn(),
      findByToken: vi.fn().mockResolvedValue({
        ok: true,
        session: { id: 'agy-conv-exit', source: 'hook' },
      }),
      detectNew: vi.fn().mockResolvedValue({ ok: true }),
    };
    const onCaptured = vi.fn();

    const handle = startAgySessionCapture({
      api,
      token: 'agy_tok_onexit01',
      baseline: null,
      launchStartedAt: 30_000,
      onCaptured,
    });

    await handle.checkOnce();
    expect(onCaptured).toHaveBeenCalledWith('agy-conv-exit');
    handle.cancel();
  });
});
