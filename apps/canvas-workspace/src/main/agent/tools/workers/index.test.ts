import { beforeEach, describe, expect, it, vi } from 'vitest';

const spawnBackendSessionMock = vi.fn();
const writeToSessionMock = vi.fn();
const hasSessionMock = vi.fn();
const getSessionScrollbackMock = vi.fn();
const tryExecuteRemoteWorkerToolMock = vi.fn();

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

vi.mock('../../../remote/agent-tools', () => ({
  tryExecuteRemoteWorkerTool: (...args: unknown[]) => tryExecuteRemoteWorkerToolMock(...args),
}));

import { createWorkerTools } from './index';
import { workerTurn } from './turn';
import { sharedStructuredWorkerManager, cleanupWorkerHookFiles } from '@pulse-coder/canvas-agent-tools';

describe('main createWorkerTools', () => {
  beforeEach(() => {
    spawnBackendSessionMock.mockReset();
    writeToSessionMock.mockReset();
    hasSessionMock.mockReset();
    getSessionScrollbackMock.mockReset();
    tryExecuteRemoteWorkerToolMock.mockReset();
    tryExecuteRemoteWorkerToolMock.mockResolvedValue({ handled: false });
  });

  it('binds concurrent interactive Workers to the dispatching conversation and rejects cross-session writes', async () => {
    spawnBackendSessionMock.mockResolvedValue({ ok: true, pid: 1234, reused: false });
    hasSessionMock.mockReturnValue(false);
    writeToSessionMock.mockReturnValue(true);
    const tools = createWorkerTools('ws-1');
    const dispatch = (sessionId: string) => workerTurn.run({ storeId: 'ws-1', sessionId }, async () => {
      await Promise.resolve();
      const response = await tools.worker_dispatch.execute({
        agentType: 'codex', title: 'Review', prompt: 'check the total', mode: 'structured',
      });
      return JSON.parse(String(response));
    });
    const workers = await Promise.all(['first', 'second'].map(dispatch));
    try {
      expect(spawnBackendSessionMock).toHaveBeenCalledTimes(2);
      expect(spawnBackendSessionMock.mock.calls[0][1]).toMatchObject({ command: 'codex' });
      expect(spawnBackendSessionMock.mock.calls[0][1].args.at(-2)).toBe('--');
      expect(spawnBackendSessionMock.mock.calls[0][1].args.at(-1)).toContain('check the total');
      expect(spawnBackendSessionMock.mock.calls[0][1].args.at(-1)).toContain('<!-- pulse-session:');
      expect(writeToSessionMock).not.toHaveBeenCalled();
      expect(workers.map(worker => sharedStructuredWorkerManager.getSnapshot(worker.ptySessionId)?.sessionId))
        .toEqual(['first', 'second']);
      const ptySessionId = workers[0].ptySessionId;
      const send = (sessionId: string) => workerTurn.run({ storeId: 'ws-1', sessionId },
        () => tools.worker_send.execute({ ptySessionId, input: 'check again' }));
      expect(JSON.parse(String(await send('second'))).ok).toBe(false);
      expect(writeToSessionMock).not.toHaveBeenCalled();
      expect(JSON.parse(String(await send('first')))).toMatchObject({ ok: true, executionConfirmed: false });
      expect(writeToSessionMock.mock.calls).toEqual([
        [ptySessionId, '\x1b[200~check again\x1b[201~'],
        [ptySessionId, '\r'],
      ]);
    } finally {
      for (const worker of workers) {
        sharedStructuredWorkerManager.markTerminalExited(worker.ptySessionId, 0);
        cleanupWorkerHookFiles(worker.dispatchId);
      }
    }
  });

  it('resumes an exited resumable interactive worker in-place and rebinds batchId on worker_send', async () => {
    spawnBackendSessionMock.mockResolvedValue({ ok: true, pid: 2222, reused: false });
    hasSessionMock.mockReturnValue(false);
    writeToSessionMock.mockReturnValue(true);
    const tools = createWorkerTools('ws-1');
    const dispatched = await workerTurn.run({ storeId: 'ws-1', sessionId: 's-resume', batchId: 'batch-1' }, async () =>
      JSON.parse(
        String(
          await tools.worker_dispatch.execute({
            agentType: 'claude-code',
            title: 'Resume test',
            prompt: 'initial prompt',
            mode: 'terminal',
          }),
        ),
      ),
    );
    try {
      const ptySessionId = dispatched.ptySessionId as string;
      sharedStructuredWorkerManager.markTerminalExited(ptySessionId, 0);
      expect(sharedStructuredWorkerManager.getSnapshot(ptySessionId)?.finishedAt).toBeDefined();
      expect(sharedStructuredWorkerManager.getSnapshot(ptySessionId)?.resumable).toBe(true);

      const resumed = await workerTurn.run({ storeId: 'ws-1', sessionId: 's-resume', batchId: 'batch-2' }, async () =>
        JSON.parse(
          String(
            await tools.worker_send.execute({
              ptySessionId,
              input: 'follow up after exit',
            }),
          ),
        ),
      );
      expect(resumed).toMatchObject({ ok: true, sent: true });
      expect(spawnBackendSessionMock).toHaveBeenCalledTimes(2);
      const resumeLaunch = spawnBackendSessionMock.mock.calls[1][1] as { command: string; args: string[] };
      expect(resumeLaunch.args.join(' ')).toContain('--resume');
      const snap = sharedStructuredWorkerManager.getSnapshot(ptySessionId);
      expect(snap?.state).toBe('running');
      expect(snap?.finishedAt).toBeUndefined();
      expect(snap?.controlOwner).toBe('router');
      expect(snap?.batchId).toBe('batch-2');
    } finally {
      sharedStructuredWorkerManager.markTerminalExited(dispatched.ptySessionId, 0);
      cleanupWorkerHookFiles(dispatched.dispatchId);
    }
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

  it('forwards remote workspace worker tools to the host daemon before local existsSync', async () => {
    const remoteDispatchResult = JSON.stringify({
      ok: true,
      mode: 'terminal',
      dispatchId: 'w-agy-remote',
      ptySessionId: 'worker:w-agy-remote',
      agentType: 'agy',
      title: 'Remote agy task',
      cwd: '/Users/host-only/project/ai-network',
    });
    tryExecuteRemoteWorkerToolMock
      .mockResolvedValueOnce({ handled: true, result: remoteDispatchResult })
      .mockResolvedValueOnce({ handled: true, result: JSON.stringify({ ok: true, sent: true }) })
      .mockResolvedValueOnce({ handled: true, result: JSON.stringify({ ok: true, output: 'remote ok' }) });

    const tools = createWorkerTools('ws-remote');
    await workerTurn.run({ storeId: 'ws-remote', sessionId: 'sess-remote', batchId: 'batch-r1' }, async () => {
      const dispatched = JSON.parse(
        String(
          await tools.worker_dispatch.execute({
            agentType: 'agy',
            title: 'Remote agy task',
            prompt: 'inspect repo',
            cwd: '/Users/host-only/project/ai-network',
          }),
        ),
      );
      expect(dispatched).toMatchObject({
        ok: true,
        ptySessionId: 'worker:w-agy-remote',
        cwd: '/Users/host-only/project/ai-network',
      });
      expect(spawnBackendSessionMock).not.toHaveBeenCalled();
      expect(tryExecuteRemoteWorkerToolMock).toHaveBeenNthCalledWith(
        1,
        'ws-remote',
        'worker_dispatch',
        expect.objectContaining({ cwd: '/Users/host-only/project/ai-network', agentType: 'agy' }),
        { sessionId: 'sess-remote', batchId: 'batch-r1' },
      );

      const sent = JSON.parse(
        String(await tools.worker_send.execute({ ptySessionId: 'worker:w-agy-remote', input: 'continue' })),
      );
      expect(sent).toMatchObject({ ok: true, sent: true });

      const read = JSON.parse(
        String(await tools.worker_read_output.execute({ ptySessionId: 'worker:w-agy-remote' })),
      );
      expect(read).toMatchObject({ ok: true, output: 'remote ok' });
    });
  });

  it('passes PULSE_WORKER_* hook env vars to spawnBackendSession for local agy workers', async () => {
    spawnBackendSessionMock.mockResolvedValue({ ok: true, pid: 3333, reused: false });
    hasSessionMock.mockReturnValue(false);
    const tools = createWorkerTools('ws-local');
    const dispatched = await workerTurn.run({ storeId: 'ws-local', sessionId: 's-agy' }, async () =>
      JSON.parse(
        String(
          await tools.worker_dispatch.execute({
            agentType: 'agy',
            title: 'Local agy',
            prompt: 'check hooks',
          }),
        ),
      ),
    );
    try {
      expect(dispatched.ok).toBe(true);
      expect(spawnBackendSessionMock).toHaveBeenCalledWith(
        expect.objectContaining({
          id: dispatched.ptySessionId,
          env: expect.objectContaining({
            PULSE_CANVAS_WORKSPACE_ID: 'ws-local',
            PULSE_WORKER_AGY_HOOK_SCRIPT: expect.stringContaining('.agy-hook.mjs'),
            PULSE_WORKER_NODE_BIN: expect.any(String),
          }),
        }),
        expect.objectContaining({ command: 'agy' }),
      );
    } finally {
      sharedStructuredWorkerManager.markTerminalExited(dispatched.ptySessionId, 0);
      cleanupWorkerHookFiles(dispatched.dispatchId);
    }
  });
});

