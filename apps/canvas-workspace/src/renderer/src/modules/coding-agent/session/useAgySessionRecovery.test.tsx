// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import type { AgentNodeData } from '../../../types';
import { useAgySessionRecovery } from './useAgySessionRecovery';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const Harness = ({
  data,
  workspaceId,
  findByToken,
  onRecovered,
}: {
  data: AgentNodeData;
  workspaceId?: string;
  findByToken: (payload: { token: string; workspaceId?: string }) => Promise<{ ok: boolean; session?: { id: string; source: 'hook' } }>;
  onRecovered: (id: string) => void;
}) => {
  useAgySessionRecovery({
    data,
    disabled: false,
    workspaceId,
    api: { findByToken },
    onRecovered,
  });
  return null;
};

describe('useAgySessionRecovery', () => {
  it('recovers a pending AGY session id from the saved hook capture token', async () => {
    const findByToken = vi.fn().mockResolvedValue({
      ok: true,
      session: { id: 'agy-recovered-1', source: 'hook' },
    });
    const onRecovered = vi.fn();
    const container = document.createElement('div');
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <Harness
          data={{
            agentType: 'agy',
            sessionId: 'pty-1',
            agySessionToken: 'agy_tok_saved123',
            viewMode: 'restart',
          }}
          workspaceId="ws-9"
          findByToken={findByToken}
          onRecovered={onRecovered}
        />,
      );
      await Promise.resolve();
    });

    expect(findByToken).toHaveBeenCalledWith({
      token: 'agy_tok_saved123',
      workspaceId: 'ws-9',
    });
    expect(onRecovered).toHaveBeenCalledWith('agy-recovered-1');

    await act(async () => {
      root.unmount();
    });
  });

  it('keeps polling while a running AGY node awaits its first turn after reload', async () => {
    vi.useFakeTimers();
    try {
      const findByToken = vi.fn()
        .mockResolvedValueOnce({ ok: true })
        .mockResolvedValueOnce({
          ok: true,
          session: { id: 'agy-recovered-late', source: 'hook' },
        });
      const onRecovered = vi.fn();
      const container = document.createElement('div');
      const root = createRoot(container);

      await act(async () => {
        root.render(
          <Harness
            data={{
              agentType: 'agy',
              sessionId: 'pty-remote-1',
              status: 'running',
              viewMode: 'running',
              agySessionToken: 'agy_tok_reload12',
            }}
            workspaceId="ws-9"
            findByToken={findByToken}
            onRecovered={onRecovered}
          />,
        );
        await Promise.resolve();
      });

      expect(findByToken).toHaveBeenCalledTimes(1);
      expect(onRecovered).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });

      expect(findByToken).toHaveBeenCalledTimes(2);
      expect(onRecovered).toHaveBeenCalledWith('agy-recovered-late');

      await act(async () => {
        root.unmount();
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
