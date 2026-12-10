import { describe, expect, it } from 'vitest';
import {
  buildStructuredWorkerSpec,
  decodeStructuredWorkerSnapshot,
  formatWorkerCompletionPrompt,
  parseStructuredWorkerJsonlLine,
} from './worker-dispatch.js';
import { createStructuredWorkerManager } from './worker-stream.js';

describe('structured worker stream-json kernel', () => {
  it('builds structured headless CLI specs for claude-code and codex', () => {
    const cc = buildStructuredWorkerSpec({
      agentType: 'claude-code',
      cliSessionId: 'sess-1',
    });
    expect(cc.command).toBe('claude');
    expect(cc.args).toEqual(['-p', '--output-format', 'stream-json', '--verbose', '--session-id', 'sess-1']);

    const ccResume = buildStructuredWorkerSpec({
      agentType: 'claude-code',
      cliSessionId: 'sess-1',
      resume: true,
    });
    expect(ccResume.args).toContain('--resume');

    const cdx = buildStructuredWorkerSpec({
      agentType: 'codex',
      codexSessionId: 'thr-9',
      resume: true,
    });
    expect(cdx.command).toBe('codex');
    expect(cdx.args).toEqual(['exec', 'resume', 'thr-9', '--json', '--skip-git-repo-check', '-']);
  });

  it('parses Claude Code and Codex JSONL stream events including Codex turn.completed', () => {
    const ccDeltas = parseStructuredWorkerJsonlLine(
      'claude-code',
      JSON.stringify({
        type: 'assistant',
        session_id: 'cc-42',
        message: {
          content: [
            { type: 'tool_use', name: 'Bash', input: { command: 'pnpm test' } },
            { type: 'text', text: 'Running the test suite.' },
          ],
        },
      }),
    );
    expect(ccDeltas).toEqual([
      { kind: 'session', sessionId: 'cc-42' },
      { kind: 'tool_start', toolName: 'Bash', detail: 'pnpm test' },
      { kind: 'text', text: 'Running the test suite.' },
    ]);

    const cdxDeltas = parseStructuredWorkerJsonlLine(
      'codex',
      JSON.stringify({
        type: 'item.started',
        thread_id: 'thr-7',
        item: { type: 'command_execution', command: 'vitest run' },
      }),
    );
    expect(cdxDeltas).toEqual([
      { kind: 'session', sessionId: 'thr-7' },
      { kind: 'tool_start', toolName: 'Bash', detail: 'vitest run' },
    ]);

    expect(
      parseStructuredWorkerJsonlLine('codex', JSON.stringify({ type: 'turn.completed' })),
    ).toEqual([{ kind: 'result', text: '', isError: false }]);
  });

  it('runs a real child process, fires onDidFinish, enforces anti-loop budget, and plans --resume takeover', async () => {
    const mgr = createStructuredWorkerManager();
    const finishedEvents: string[] = [];
    const unsubscribe = mgr.onDidFinish((snap) => {
      finishedEvents.push(formatWorkerCompletionPrompt(snap));
    });

    const fakeCliScript = [
      'const fs = require("node:fs");',
      'const prompt = fs.readFileSync(0, "utf8").trim();',
      'console.log(JSON.stringify({ type: "assistant", session_id: "real-cc-99", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "pnpm test" } }] } }));',
      'console.log(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", is_error: false }] } }));',
      'console.log(JSON.stringify({ type: "result", is_error: false, result: "Done: " + prompt }));',
    ].join(' ');

    const { writeFileSync, chmodSync, mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'pulse-worker-stream-'));
    const bin = join(dir, 'fake-claude.cjs');
    writeFileSync(bin, `#!/usr/bin/env node\n${fakeCliScript}\n`, 'utf8');
    chmodSync(bin, 0o755);

    try {
      mgr.start({
        dispatchId: 'w-cc-test01',
        ptySessionId: 'worker:w-cc-test01',
        agentType: 'claude-code',
        title: 'Run tests',
        prompt: 'verify worker stream',
        cwd: dir,
        workspaceId: 'ws-1',
        sessionId: 'sess-99',
        cliSessionId: 'init-id',
        commandOverride: bin,
      });

      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && mgr.isRunning('worker:w-cc-test01')) {
        await new Promise((r) => setTimeout(r, 30));
      }

      const snap = mgr.getSnapshot('worker:w-cc-test01');
      expect(snap).not.toBeNull();
      expect(snap?.state).toBe('completed');
      expect(snap?.stepCount).toBe(1);
      expect(snap?.cliSessionId).toBe('real-cc-99');
      expect(snap?.finalResult).toBe('Done: verify worker stream');

      expect(finishedEvents).toHaveLength(1);
      expect(finishedEvents[0]).toContain('[Worker Event]');
      expect(finishedEvents[0]).toContain('Done: verify worker stream');

      for (let i = 0; i < 5; i++) {
        expect(mgr.consumeAutoRelayBudget('ws-1:sess-99', 5)).toBe(true);
      }
      expect(mgr.consumeAutoRelayBudget('ws-1:sess-99', 5)).toBe(false);
      mgr.resetAutoRelayCount('ws-1:sess-99');
      expect(mgr.consumeAutoRelayBudget('ws-1:sess-99', 5)).toBe(true);

      const encoded = mgr.getEncodedScrollback('worker:w-cc-test01');
      const decoded = decodeStructuredWorkerSnapshot(encoded ?? undefined);
      expect(decoded?.finalResult).toBe('Done: verify worker stream');
      expect(decoded?.stepCount).toBe(1);

      const takeover = mgr.buildTakeoverCommand('worker:w-cc-test01');
      expect(takeover).toContain("--resume 'real-cc-99'");
      expect(takeover).toContain('--settings');
    } finally {
      unsubscribe();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists snapshots across restarts, normalizes stale active runs, and syncs PTY hook events', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { prepareWorkerPtyHooks, cleanupWorkerHookFiles } = await import('./worker-hooks.js');

    const dir = mkdtempSync(join(tmpdir(), 'pulse-worker-persist-'));
    const persistFile = join(dir, 'worker-snapshots.json');
    try {
      const mgr1 = createStructuredWorkerManager();
      mgr1.enablePersistence(persistFile);
      mgr1.registerTerminalWorker({
        dispatchId: 'w-cdx-hook1',
        ptySessionId: 'worker:w-cdx-hook1',
        agentType: 'codex',
        title: 'Audit H5 interactions',
        cwd: dir,
      });

      const claudeHooks = prepareWorkerPtyHooks('claude-code', 'w-cc-hook1', 'worker:w-cc-hook1', dir);
      expect(claudeHooks.claudeSettingsFile).toContain('w-cc-hook1.claude-settings.json');
      const codexHooks = prepareWorkerPtyHooks('codex', 'w-cdx-hook1', 'worker:w-cdx-hook1', dir);
      expect(codexHooks.codexNotifyCommand?.slice(0, 2)).toEqual(['env', 'ELECTRON_RUN_AS_NODE=1']);
      expect(codexHooks.codexNotifyCommand?.[3]).toContain('w-cdx-hook1.codex-notify.mjs');

      mgr1.applyHookEvent({
        dispatchId: 'w-cdx-hook1',
        ptySessionId: 'worker:w-cdx-hook1',
        state: 'needs_attention',
        ts: Date.now(),
        codexSessionId: 'thr-hook-42',
        summaryLine: 'Waiting for permission',
      });
      const updated = mgr1.getSnapshot('worker:w-cdx-hook1');
      expect(updated?.state).toBe('needs_attention');
      expect(updated?.codexSessionId).toBe('thr-hook-42');
      expect(updated?.summaryLine).toBe('Waiting for permission');

      // Wait for debounced atomic persistence.
      await new Promise((r) => setTimeout(r, 500));

      // Fresh manager simulating host restart should normalize stale active run to 'exited'.
      const mgr2 = createStructuredWorkerManager();
      mgr2.enablePersistence(persistFile);
      const restored = mgr2.getSnapshot('worker:w-cdx-hook1');
      expect(restored?.state).toBe('exited');
      expect(restored?.codexSessionId).toBe('thr-hook-42');

      // Terminal exit marks completed on exitCode 0 and allows future takeover again.
      mgr1.markTerminalExited('worker:w-cdx-hook1', 0);
      expect(mgr1.getSnapshot('worker:w-cdx-hook1')?.state).toBe('completed');
      cleanupWorkerHookFiles('w-cc-hook1', dir);
      cleanupWorkerHookFiles('w-cdx-hook1', dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('queues follow-up while running, chains it on completion before onDidFinish, and keeps multi-line text', async () => {
    const { chmodSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'pulse-worker-queue-'));
    try {
      const fakeCli = join(dir, 'fake-claude-queue.mjs');
      const stateFile = join(dir, 'turn-count.txt');
      writeFileSync(
        fakeCli,
        [
          '#!/usr/bin/env node',
          'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
          `const sf = ${JSON.stringify(stateFile)};`,
          'const turn = existsSync(sf) ? Number(readFileSync(sf, "utf8")) + 1 : 1;',
          'writeFileSync(sf, String(turn));',
          'let stdin = "";',
          'process.stdin.on("data", (d) => (stdin += d.toString()));',
          'process.stdin.on("end", () => {',
          '  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "cc-q-1" }));',
          '  if (turn === 1) {',
          '    setTimeout(() => {',
          '      console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Line one\\nLine two" }] } }));',
          '      console.log(JSON.stringify({ type: "result", result: "Turn 1 done", is_error: false }));',
          '    }, 180);',
          '  } else {',
          '    console.log(JSON.stringify({ type: "result", result: `Turn 2: ${stdin.trim()}`, is_error: false }));',
          '  }',
          '});',
        ].join('\n'),
      );
      chmodSync(fakeCli, 0o755);

      const mgr = createStructuredWorkerManager();
      let finishCount = 0;
      const done = new Promise<void>((resolve) => {
        mgr.onDidFinish(() => {
          finishCount += 1;
          resolve();
        });
      });

      mgr.start({
        dispatchId: 'w-q-1',
        ptySessionId: 'worker:w-q-1',
        agentType: 'claude-code',
        title: 'Queue test',
        prompt: 'First prompt',
        cwd: dir,
        sessionId: 'sess-q',
        commandOverride: fakeCli,
      });

      const queued = mgr.sendFollowUp('worker:w-q-1', 'Also run unit tests');
      expect(queued).toEqual({ ok: true, queued: true });

      await done;
      expect(finishCount).toBe(1);
      const snap = mgr.getSnapshot('worker:w-q-1');
      expect(snap?.state).toBe('completed');
      expect(snap?.finalResult).toBe('Turn 2: Also run unit tests');
      expect(snap?.logLines).toContain('Line one');
      expect(snap?.logLines).toContain('Line two');
      expect(snap?.logLines.some((l) => l.includes('Queued follow-up: Also run unit tests'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
