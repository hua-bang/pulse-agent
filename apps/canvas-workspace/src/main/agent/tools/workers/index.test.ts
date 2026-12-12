import { beforeEach, describe, expect, it, vi } from 'vitest';

const spawnBackendSessionMock = vi.fn();
const writeToSessionMock = vi.fn();
const hasSessionMock = vi.fn();
const getSessionScrollbackMock = vi.fn();

vi.mock('../../../terminal/pty-manager', () => ({
  spawnBackendSession: (...args: unknown[]) => spawnBackendSessionMock(...args),
  writeToSession: (...args: unknown[]) => writeToSessionMock(...args),
  hasSession: (...args: unknown[]) => hasSessionMock(...args),
}));

vi.mock('../../../terminal/session-output', () => ({
  getSessionScrollback: (...args: unknown[]) => getSessionScrollbackMock(...args),
  waitForSessionShellReady: vi.fn(async () => {}),
}));

vi.mock('../../workspace/workspace-meta', () => ({
  readWorkspaceMeta: vi.fn(async () => ({ rootFolder: process.cwd() })),
}));

import { createWorkerTools } from './index';

describe('main createWorkerTools', () => {
  beforeEach(() => {
    spawnBackendSessionMock.mockReset();
    writeToSessionMock.mockReset();
    hasSessionMock.mockReset();
    getSessionScrollbackMock.mockReset();
  });

  it('dispatches a worker PTY asynchronously, sends follow-up input, and reads output', async () => {
    spawnBackendSessionMock.mockResolvedValue({ ok: true, pid: 1234, reused: false });
    writeToSessionMock.mockReturnValue(true);
    hasSessionMock.mockReturnValue(true);
    getSessionScrollbackMock.mockReturnValue({ ok: true, text: 'all tests passed' });

    const tools = createWorkerTools('ws-1');
    const raw = String(
      await tools.worker_dispatch.execute({
        agentType: 'codex',
        title: 'Fix types',
        prompt: 'run typecheck',
        mode: 'terminal',
      }),
    );
    const dispatched = JSON.parse(raw) as {
      ok: boolean;
      dispatchId: string;
      ptySessionId: string;
      codexSessionMarker?: string;
    };

    expect(dispatched.ok).toBe(true);
    expect(dispatched.dispatchId).toMatch(/^w-cdx-/);
    expect(dispatched.ptySessionId).toBe(`worker:${dispatched.dispatchId}`);
    expect(dispatched.codexSessionMarker).toBeTruthy();
    expect(spawnBackendSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: dispatched.ptySessionId, workspaceId: 'ws-1' }),
    );
    expect(writeToSessionMock).toHaveBeenCalledWith(
      dispatched.ptySessionId,
      expect.stringContaining('codex'),
    );

    const sendRes = JSON.parse(
      String(
        await tools.worker_send.execute({ ptySessionId: dispatched.ptySessionId, input: 'y' }),
      ),
    ) as { ok: boolean };
    expect(sendRes.ok).toBe(true);
    expect(writeToSessionMock).toHaveBeenCalledWith(dispatched.ptySessionId, 'y');
    expect(writeToSessionMock).toHaveBeenLastCalledWith(dispatched.ptySessionId, '\r');

    const readRes = JSON.parse(
      String(await tools.worker_read_output.execute({ ptySessionId: dispatched.ptySessionId })),
    ) as { ok: boolean; alive: boolean; state: string; summaryLine: string; output: string };
    expect(readRes).toMatchObject({
      ok: true,
      alive: true,
      state: 'running',
      summaryLine: 'all tests passed',
      output: 'all tests passed',
    });
  });
});
