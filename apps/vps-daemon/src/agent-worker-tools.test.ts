import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cleanupWorkerHookFiles, sharedStructuredWorkerManager } from '@pulse-coder/canvas-agent-tools';
import { createVpsWorkerTools } from './agent-worker-tools.js';
import { PtyHub, type ManagedPtyProcess } from './pty-hub.js';
import { startVpsDaemon } from './server.js';

function createFakePtyHub() {
  const writes: string[] = [];
  const dataListeners: Array<(data: string) => void> = [];
  let pidSeq = 4000;

  const launches: { shell: string; args?: string[] }[] = [];
  const ptyHub = new PtyHub(process.cwd(), async ({ shell, args }) => {
    launches.push({ shell, args });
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

  return { ptyHub, writes, launches };
}

describe('createVpsWorkerTools', () => {
  it.each([['codex', 'codex'], ['claude-code', 'claude'], ['agy', 'agy']])(
    'keeps a single %s PTY for interactive chat and terminal input',
    async (agentType, command) => {
      const { ptyHub, launches, writes } = createFakePtyHub();
      const context = {
        ptyHub, sessionId: 'chat', workspaceId: 'ws', workDir: process.cwd(), interactiveWorkers: true,
      };
      const tools = createVpsWorkerTools(context);
      const prompt = 'inspect "checkout" & report';
      const result = JSON.parse(String(await tools.worker_dispatch.execute({ agentType, title: 'Demo', prompt, mode: 'structured' })));
      expect(result).toMatchObject({ ok: true, mode: 'terminal' });
      const { ptySessionId } = result;
      expect(launches[0].shell).toBe(command);
      if (agentType === 'codex') {
        expect(launches[0].args?.at(-1)).toContain(prompt);
        expect(launches[0].args?.at(-1)).toContain('<!-- pulse-session:');
      } else {
        expect(launches[0].args?.at(-1)).toBe(prompt);
      }
      expect(launches[0].args?.some(arg => arg.includes('dangerously'))).toBe(false);
      const worker = sharedStructuredWorkerManager.getSnapshot(ptySessionId);
      expect(worker).toMatchObject({ sessionId: 'chat', interactive: true, promptPreview: prompt });
      const other = createVpsWorkerTools({ ...context, sessionId: 'other' });
      const sent = async (target: typeof tools) => JSON.parse(String(await target.worker_send.execute({
        ptySessionId, input: 'check again',
      })));
      expect((await sent(other)).ok).toBe(false);
      expect(await sent(tools)).toMatchObject({ ok: true, executionConfirmed: false });
      expect(sharedStructuredWorkerManager.getSnapshot(ptySessionId)?.controlOwner).toBe('router');
      expect(ptyHub.write(ptySessionId, 'from terminal\r')).toBe(true);
      const promptBody = agentType === 'codex' ? '\x1b[200~check again\x1b[201~' : 'check again';
      expect(writes).toEqual([promptBody, '\r', 'from terminal\r']);
      expect(await ptyHub.spawnOrReuse({ id: ptySessionId })).toMatchObject({ ok: true, reused: true });
      expect(launches).toHaveLength(1);
      ptyHub.kill(ptySessionId);
      sharedStructuredWorkerManager.markTerminalExited(ptySessionId, 0);
      expect((await ptyHub.spawnOrReuse({ id: ptySessionId })).ok).toBe(false);
      if (agentType === 'claude-code') {
        // claude-code has a cliSessionId from dispatch, so worker_send resumes it in-place.
        expect(await sent(tools)).toMatchObject({ ok: true, sent: true });
        expect(launches).toHaveLength(2);
        expect(launches[1].args?.join(' ')).toContain('--resume');
        const resumedSnap = sharedStructuredWorkerManager.getSnapshot(ptySessionId);
        expect(resumedSnap?.state).toBe('running');
        expect(resumedSnap?.finishedAt).toBeUndefined();
        expect(resumedSnap?.controlOwner).toBe('router');
      } else {
        expect((await sent(tools)).ok).toBe(false);
        expect(launches).toHaveLength(1);
      }
    },
  );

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

  it('executes worker_dispatch, worker_send, and worker_read_output over HTTP /v1/tools/exec with host cwd and hook env', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'pulse-vps-worker-rpc-data-'));
    const hostProjectDir = mkdtempSync(join(tmpdir(), 'pulse-vps-worker-rpc-proj-'));
    const outsideDir = mkdtempSync(join(tmpdir(), 'pulse-vps-worker-rpc-out-'));
    const spawned: Array<{ shell: string; cwd: string; env: Record<string, string> }> = [];
    const writes: string[] = [];
    let pidSeq = 6000;
    const token = 'worker-rpc-secret';

    const daemon = await startVpsDaemon({
      host: '127.0.0.1',
      port: 0,
      token,
      dataDir,
      workDir: hostProjectDir,
      ptySpawner: async ({ shell, cwd, env }) => {
        const listeners: Array<(data: string) => void> = [];
        spawned.push({ shell, cwd, env: { ...env } });
        return {
          pid: ++pidSeq,
          write: (data) => {
            writes.push(data);
            for (const fn of listeners) fn(`host-reply:${data}`);
          },
          resize: () => {},
          kill: () => {},
          onData: (fn) => {
            listeners.push(fn);
          },
          onExit: () => {},
        };
      },
    });

    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };
    let dispatchId: string | undefined;
    let ptySessionId: string | undefined;

    try {
      const dispatchRes = await fetch(`${daemon.url}/v1/tools/exec`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          tool: 'worker_dispatch',
          workspaceId: 'ws-remote-1',
          sessionId: 'sess-remote-1',
          batchId: 'batch-1',
          input: {
            agentType: 'agy',
            title: 'Remote agy host task',
            prompt: 'check host repo',
            cwd: hostProjectDir,
          },
        }),
      });
      expect(dispatchRes.status).toBe(200);
      const dispatchBody = (await dispatchRes.json()) as { ok: boolean; result: string };
      expect(dispatchBody.ok).toBe(true);
      const dispatched = JSON.parse(dispatchBody.result) as {
        ok: boolean;
        mode: string;
        dispatchId: string;
        ptySessionId: string;
        cwd: string;
      };
      dispatchId = dispatched.dispatchId;
      ptySessionId = dispatched.ptySessionId;

      expect(dispatched).toMatchObject({
        ok: true,
        mode: 'terminal',
        cwd: hostProjectDir,
      });
      expect(spawned).toHaveLength(1);
      expect(spawned[0].shell).toBe('agy');
      expect(spawned[0].cwd).toBe(hostProjectDir);
      expect(spawned[0].env.PULSE_WORKER_AGY_HOOK_SCRIPT).toContain('.agy-hook.mjs');
      expect(spawned[0].env.PULSE_WORKER_NODE_BIN).toBeTruthy();

      const sendRes = await fetch(`${daemon.url}/v1/tools/exec`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          tool: 'worker_send',
          workspaceId: 'ws-remote-1',
          sessionId: 'sess-remote-1',
          input: { ptySessionId, input: 'status check' },
        }),
      });
      expect(sendRes.status).toBe(200);
      const sendBody = (await sendRes.json()) as { ok: boolean; result: string };
      expect(JSON.parse(sendBody.result)).toMatchObject({ ok: true, sent: true });
      expect(writes).toEqual(['status check', '\r']);

      const readRes = await fetch(`${daemon.url}/v1/tools/exec`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          tool: 'worker_read_output',
          workspaceId: 'ws-remote-1',
          sessionId: 'sess-remote-1',
          input: { ptySessionId },
        }),
      });
      expect(readRes.status).toBe(200);
      const readBody = (await readRes.json()) as { ok: boolean; result: string };
      expect(JSON.parse(readBody.result)).toMatchObject({
        ok: true,
        alive: true,
      });

      // Collaborator share token cannot dispatch a worker outside its workspace root.
      const shareCreateRes = await fetch(`${daemon.url}/v1/shares`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ workspaceId: 'ws-remote-1', role: 'collaborator' }),
      });
      const shareCreated = (await shareCreateRes.json()) as { share: { token: string } };
      const escapeRes = await fetch(`${daemon.url}/v1/tools/exec`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${shareCreated.share.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          tool: 'worker_dispatch',
          workspaceId: 'ws-remote-1',
          sessionId: 'sess-share',
          input: {
            agentType: 'agy',
            title: 'Escape attempt',
            prompt: 'should be blocked',
            cwd: outsideDir,
          },
        }),
      });
      expect(escapeRes.status).toBe(403);

      // Collaborator share token for a different workspace cannot read or write ws-remote-1's worker or plain PTY.
      const plainPtyRes = await fetch(`${daemon.url}/v1/pty/spawn`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ id: 'plain-ws-remote-1', workspaceId: 'ws-remote-1', cwd: hostProjectDir }),
      });
      expect(plainPtyRes.status).toBe(200);

      const otherShareRes = await fetch(`${daemon.url}/v1/shares`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ workspaceId: 'ws-other', role: 'collaborator' }),
      });
      const otherShare = (await otherShareRes.json()) as { share: { token: string } };
      const otherHeaders = {
        Authorization: `Bearer ${otherShare.share.token}`,
        'Content-Type': 'application/json',
      };

      for (const targetId of [ptySessionId, 'plain-ws-remote-1']) {
        const crossSend = await fetch(`${daemon.url}/v1/tools/exec`, {
          method: 'POST',
          headers: otherHeaders,
          body: JSON.stringify({
            tool: 'worker_send',
            workspaceId: 'ws-other',
            input: { ptySessionId: targetId, input: 'injected' },
          }),
        });
        expect(crossSend.status).toBe(403);

        const crossRead = await fetch(`${daemon.url}/v1/tools/exec`, {
          method: 'POST',
          headers: otherHeaders,
          body: JSON.stringify({
            tool: 'worker_read_output',
            workspaceId: 'ws-other',
            input: { ptySessionId: targetId },
          }),
        });
        expect(crossRead.status).toBe(403);
      }
    } finally {
      if (ptySessionId) sharedStructuredWorkerManager.markTerminalExited(ptySessionId, 0);
      if (dispatchId) cleanupWorkerHookFiles(dispatchId);
      await daemon.close();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(hostProjectDir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

