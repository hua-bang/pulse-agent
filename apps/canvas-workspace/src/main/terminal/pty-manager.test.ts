import { beforeEach, describe, expect, it, vi } from 'vitest';

const ptySpawnMock = vi.fn();

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn(),
    on: vi.fn(),
  },
}));

vi.mock('node-pty', () => ({
  spawn: (...args: unknown[]) => ptySpawnMock(...args),
}));

vi.mock('../remote/pty-bridge', () => ({
  trySpawnRemotePty: vi.fn(async () => null),
}));

import { killSession, spawnBackendSession } from './pty-manager';

describe('pty-manager env forwarding', () => {
  beforeEach(() => {
    ptySpawnMock.mockReset();
    ptySpawnMock.mockReturnValue({
      pid: 9001,
      write: vi.fn(),
      resize: vi.fn(),
      kill: vi.fn(),
      onData: vi.fn(),
      onExit: vi.fn(),
    });
  });

  it('forwards PULSE_WORKER_* and PULSE_CANVAS_* env vars while filtering arbitrary keys', async () => {
    const id = 'worker:test-agy-env';
    const res = await spawnBackendSession(
      {
        id,
        workspaceId: 'ws-env-1',
        cols: 120,
        rows: 32,
        env: {
          PULSE_WORKER_AGY_HOOK_SCRIPT: '/tmp/pulse-worker-hooks/w-agy-1.agy-hook.mjs',
          PULSE_WORKER_NODE_BIN: '/usr/local/bin/node',
          PULSE_CANVAS_CUSTOM_FLAG: '1',
          UNRELATED_SECRET: 'should-not-pass',
        },
      },
      { command: 'agy', args: ['-i', 'hello'] },
    );

    try {
      expect(res.ok).toBe(true);
      expect(ptySpawnMock).toHaveBeenCalledTimes(1);
      const spawnOptions = ptySpawnMock.mock.calls[0][2] as { env: Record<string, string> };
      expect(spawnOptions.env.PULSE_WORKER_AGY_HOOK_SCRIPT).toBe(
        '/tmp/pulse-worker-hooks/w-agy-1.agy-hook.mjs',
      );
      expect(spawnOptions.env.PULSE_WORKER_NODE_BIN).toBe('/usr/local/bin/node');
      expect(spawnOptions.env.PULSE_CANVAS_CUSTOM_FLAG).toBe('1');
      expect(spawnOptions.env.PULSE_CANVAS_WORKSPACE_ID).toBe('ws-env-1');
      expect(spawnOptions.env.UNRELATED_SECRET).toBeUndefined();
    } finally {
      killSession(id);
    }
  });
});
