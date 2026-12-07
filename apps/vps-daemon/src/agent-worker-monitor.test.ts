import { describe, expect, it, vi } from 'vitest';
import { createWorkerLifecycleMonitor, resumeVpsWorkerSession } from './agent-worker-monitor.js';
import type { ManagedPtyProcess, PtyHub } from './pty-hub.js';
import { PtyHub as RealPtyHub } from './pty-hub.js';

function createFakePty() {
  const written: string[] = [];
  let dataListener: ((data: string) => void) | undefined;
  let exitListener: ((event: { exitCode: number }) => void) | undefined;
  const proc: ManagedPtyProcess = {
    pid: 4321,
    write: (data: string) => {
      written.push(data);
    },
    resize: () => {},
    kill: () => {
      exitListener?.({ exitCode: 0 });
    },
    onData: (cb) => {
      dataListener = cb;
    },
    onExit: (cb) => {
      exitListener = cb;
    },
  };
  return {
    proc,
    written,
    emitData: (data: string) => dataListener?.(data),
    emitExit: (exitCode: number) => exitListener?.({ exitCode }),
  };
}

describe('agent-worker-monitor', () => {
  it('detects waiting_input after settle window and wakes up on exit', async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakePty();
      const hub = new RealPtyHub('/tmp', async () => fake.proc);
      await hub.spawnOrReuse({ id: 'worker:w-cc-111111', cwd: '/tmp' }, { kind: 'admin' });

      const wakeups: Array<{ status: string; exitCode?: number }> = [];
      const monitor = createWorkerLifecycleMonitor({
        ptyHub: hub,
        settleMs: 500,
        onWakeup: (_meta, event) => {
          wakeups.push({ status: event.status, exitCode: event.exitCode });
        },
      });

      monitor.track({
        dispatchId: 'w-cc-111111',
        ptySessionId: 'worker:w-cc-111111',
        agentType: 'claude-code',
        title: 'Fix auth bug',
        workspaceId: 'ws-1',
        sessionId: 'sess-1',
      });

      fake.emitData('Editing auth.ts...\nDo you want to proceed? (y/n)');
      vi.advanceTimersByTime(600);
      expect(wakeups).toEqual([{ status: 'waiting_input', exitCode: undefined }]);
      expect(monitor.getStatus('worker:w-cc-111111')).toBe('waiting_input');

      fake.emitExit(0);
      expect(wakeups).toEqual([
        { status: 'waiting_input', exitCode: undefined },
        { status: 'exited', exitCode: 0 },
      ]);
      expect(monitor.getStatus('worker:w-cc-111111')).toBe('exited');
      monitor.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns alive without re-spawning when PTY exists, and auto-resumes when dead', async () => {
    const fakes: ReturnType<typeof createFakePty>[] = [];
    const hub = new RealPtyHub('/tmp', async () => {
      const next = createFakePty();
      fakes.push(next);
      return next.proc;
    });

    const first = await resumeVpsWorkerSession(
      hub as PtyHub,
      {
        ptySessionId: 'worker:w-cc-222222',
        agentType: 'claude-code',
        cliSessionId: 'uuid-resume-1',
        cwd: '/tmp',
      },
      '/tmp',
    );
    expect(first).toEqual({
      ok: true,
      ptySessionId: 'worker:w-cc-222222',
      alive: true,
      resumed: true,
    });
    expect(fakes[0]?.written.join('')).toContain("claude --resume 'uuid-resume-1'");

    // Second call while still alive must be a no-op (resumed: false).
    const second = await resumeVpsWorkerSession(
      hub as PtyHub,
      {
        ptySessionId: 'worker:w-cc-222222',
        agentType: 'claude-code',
        cliSessionId: 'uuid-resume-1',
        cwd: '/tmp',
      },
      '/tmp',
    );
    expect(second).toEqual({
      ok: true,
      ptySessionId: 'worker:w-cc-222222',
      alive: true,
      resumed: false,
    });
    expect(fakes).toHaveLength(1);
  });
});
