import { describe, expect, it } from 'vitest';
import { createVpsWorkerTools } from './agent-worker-tools.js';
import { PtyHub, type ManagedPtyProcess } from './pty-hub.js';

function createFakePtyHub() {
  const writes: string[] = [];
  const dataListeners: Array<(data: string) => void> = [];
  let pidSeq = 4000;

  const ptyHub = new PtyHub(process.cwd(), async () => {
    const proc: ManagedPtyProcess = {
      pid: ++pidSeq,
      write: (data) => {
        writes.push(data);
        for (const listener of dataListeners) {
          listener(`\x1b[32mecho:\x1b[0m ${data}`);
        }
      },
      resize: () => {},
      kill: () => {},
      onData: (listener) => {
        dataListeners.push(listener);
      },
      onExit: () => {},
    };
    return proc;
  });

  return { ptyHub, writes };
}

describe('createVpsWorkerTools', () => {
  it('dispatches a worker asynchronously in PtyHub, supports follow-up sends, and reads clean output', async () => {
    const { ptyHub, writes } = createFakePtyHub();
    const tools = createVpsWorkerTools({
      ptyHub,
      workspaceId: 'ws-1',
      workDir: process.cwd(),
    });

    const dispatchRaw = String(
      await tools.worker_dispatch.execute({
        agentType: 'claude-code',
        title: 'Run unit tests',
        prompt: 'check failing tests',
        mode: 'terminal',
      }),
    );
    const dispatched = JSON.parse(dispatchRaw) as {
      ok: boolean;
      dispatchId: string;
      ptySessionId: string;
      cliSessionId?: string;
      agentType: string;
    };

    expect(dispatched.ok).toBe(true);
    expect(dispatched.dispatchId).toMatch(/^w-cc-/);
    expect(dispatched.ptySessionId).toBe(`worker:${dispatched.dispatchId}`);
    expect(dispatched.cliSessionId).toBeTruthy();
    expect(writes[0]).toContain('claude --session-id');
    expect(writes[0]).toContain('check failing tests');

    const sendRaw = String(
      await tools.worker_send.execute({
        ptySessionId: dispatched.ptySessionId,
        input: 'continue with fix',
      }),
    );
    expect(JSON.parse(sendRaw)).toMatchObject({ ok: true, sent: true });
    expect(writes[1]).toBe('continue with fix');
    expect(writes[2]).toBe('\r');

    const readRaw = String(
      await tools.worker_read_output.execute({
        ptySessionId: dispatched.ptySessionId,
      }),
    );
    const readRes = JSON.parse(readRaw) as {
      ok: boolean;
      alive: boolean;
      state: string;
      summaryLine: string;
      output: string;
    };
    expect(readRes.ok).toBe(true);
    expect(readRes.alive).toBe(true);
    expect(readRes.state).toBe('running');
    expect(readRes.output).toContain('continue with fix');
    expect(readRes.output).not.toContain('\x1b[');
  });

  it('rejects missing cwd and unknown ptySessionId cleanly', async () => {
    const { ptyHub } = createFakePtyHub();
    const tools = createVpsWorkerTools({
      ptyHub,
      workspaceId: 'ws-1',
      workDir: process.cwd(),
    });

    const badCwd = JSON.parse(
      String(
        await tools.worker_dispatch.execute({
          agentType: 'codex',
          title: 'Bad cwd',
          prompt: 'hello',
          cwd: '/definitely/nonexistent/path/xyz',
        }),
      ),
    ) as { ok: boolean; error: string };
    expect(badCwd.ok).toBe(false);
    expect(badCwd.error).toContain('does not exist');

    const badSend = JSON.parse(
      String(
        await tools.worker_send.execute({
          ptySessionId: 'worker:missing',
          input: 'hi',
        }),
      ),
    ) as { ok: boolean };
    expect(badSend.ok).toBe(false);
  });
});
