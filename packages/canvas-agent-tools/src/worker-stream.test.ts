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

    const agy = buildStructuredWorkerSpec({
      agentType: 'agy',
      dangerousMode: true,
    });
    expect(agy.command).toBe('agy');
    expect(agy.args).toEqual([
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--dangerously-skip-permissions',
    ]);

    const agyResume = buildStructuredWorkerSpec({
      agentType: 'agy',
      cliSessionId: 'conv-77',
      resume: true,
      dangerousMode: true,
    });
    expect(agyResume.args).toEqual([
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--conversation',
      'conv-77',
      '--dangerously-skip-permissions',
    ]);
  });

  it('parses Claude Code, Codex, and Antigravity (agy) JSONL stream events', () => {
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

    expect(
      parseStructuredWorkerJsonlLine(
        'agy',
        JSON.stringify({ event: 'init', conversation_id: 'agy-conv-1', init: {} }),
      ),
    ).toEqual([{ kind: 'session', sessionId: 'agy-conv-1' }]);

    expect(
      parseStructuredWorkerJsonlLine(
        'agy',
        JSON.stringify({
          event: 'step_update',
          step_update: {
            step_type: 'tool',
            state: 'ACTIVE',
            tool_name: 'run_command',
            tool_info: { name: 'run_command', parameters: { command: 'pnpm lint' } },
          },
        }),
      ),
    ).toEqual([{ kind: 'tool_start', toolName: 'run_command', detail: 'pnpm lint' }]);

    expect(
      parseStructuredWorkerJsonlLine(
        'agy',
        JSON.stringify({
          event: 'step_update',
          step_update: {
            step_type: 'tool',
            state: 'DONE',
            tool_name: 'run_command',
            tool_info: { name: 'run_command', error: { message: 'exit 1' } },
          },
        }),
      ),
    ).toEqual([{ kind: 'tool_end', toolName: 'run_command', failed: true }]);

    expect(
      parseStructuredWorkerJsonlLine(
        'agy',
        JSON.stringify({
          event: 'step_update',
          step_update: { step_type: 'agent_response', text_delta: 'Fixed the bug.' },
        }),
      ),
    ).toEqual([{ kind: 'text', text: 'Fixed the bug.' }]);

    expect(
      parseStructuredWorkerJsonlLine(
        'agy',
        JSON.stringify({
          event: 'result',
          result: { conversation_id: 'agy-conv-1', status: 'SUCCESS', response: 'All green.' },
        }),
      ),
    ).toEqual([
      { kind: 'session', sessionId: 'agy-conv-1' },
      { kind: 'result', text: 'All green.', isError: false },
    ]);

    expect(
      parseStructuredWorkerJsonlLine(
        'agy',
        JSON.stringify({
          event: 'result',
          result: { status: 'ERROR', error: 'Quota exceeded' },
        }),
      ),
    ).toEqual([{ kind: 'result', text: 'Quota exceeded', isError: true }]);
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

      const snapshot = decodeStructuredWorkerSnapshot(mgr1.getEncodedScrollback('worker:w-cdx-hook1', 'raw output')!);
      expect(snapshot?.logLines).toEqual(['raw output']);
      expect(snapshot?.progressLines).toContain('Waiting for permission');
      expect(snapshot?.device).toBeTruthy();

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
      mgr1.applyHookEvent({ dispatchId: 'w-cdx-hook1', ptySessionId: 'worker:w-cdx-hook1', state: 'running', ts: Date.now() });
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

  it('runs a real agy child process with stream-json stdin, captures conversation_id, and plans --conversation takeover', async () => {
    const { chmodSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { prepareWorkerPtyHooks } = await import('./worker-hooks.js');

    const dir = mkdtempSync(join(tmpdir(), 'pulse-worker-agy-'));
    const bin = join(dir, 'fake-agy.cjs');
    const fakeAgyScript = [
      'const fs = require("node:fs");',
      'const raw = fs.readFileSync(0, "utf8").trim();',
      'const msg = JSON.parse(raw);',
      'console.log(JSON.stringify({ event: "init", conversation_id: "agy-conv-99", init: {} }));',
      'console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "tool", state: "ACTIVE", tool_name: "run_command", tool_info: { parameters: { command: "pnpm test" } } } }));',
      'console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "tool", state: "DONE", tool_name: "run_command", tool_info: {} } }));',
      'console.log(JSON.stringify({ event: "result", result: { conversation_id: "agy-conv-99", status: "SUCCESS", response: "AGY done: " + msg.message.content } }));',
    ].join(' ');
    writeFileSync(bin, `#!/usr/bin/env node\n${fakeAgyScript}\n`, 'utf8');
    chmodSync(bin, 0o755);

    try {
      const agyHooks = prepareWorkerPtyHooks('agy', 'w-agy-test01', 'worker:w-agy-test01', dir);
      expect(agyHooks.claudeSettingsFile).toBeUndefined();
      expect(agyHooks.codexNotifyCommand).toBeUndefined();

      const mgr = createStructuredWorkerManager();
      mgr.start({
        dispatchId: 'w-agy-test01',
        ptySessionId: 'worker:w-agy-test01',
        agentType: 'agy',
        title: 'Run agy task',
        prompt: 'fix flaky test',
        cwd: dir,
        dangerousMode: true,
        commandOverride: bin,
      });

      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && mgr.isRunning('worker:w-agy-test01')) {
        await new Promise((r) => setTimeout(r, 30));
      }

      const snap = mgr.getSnapshot('worker:w-agy-test01');
      expect(snap?.state).toBe('completed');
      expect(snap?.stepCount).toBe(1);
      expect(snap?.cliSessionId).toBe('agy-conv-99');
      expect(snap?.finalResult).toBe('AGY done: fix flaky test');

      const takeover = mgr.buildTakeoverCommand('worker:w-agy-test01');
      expect(takeover).toContain("--conversation 'agy-conv-99'");
      expect(takeover).toContain('--dangerously-skip-permissions');
      expect(takeover).not.toContain('notify=');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it('takes the model from assistant responses only', () => {
  const message = { model: 'actual-model', content: [] };
  expect(parseStructuredWorkerJsonlLine('claude-code', JSON.stringify({ type: 'user', message }))).toEqual([]);
  expect(parseStructuredWorkerJsonlLine('claude-code', JSON.stringify({ type: 'assistant', message })))
    .toContainEqual({ kind: 'model', model: 'actual-model' });
  expect(parseStructuredWorkerJsonlLine('codex', JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', model: 'response' } })))
    .toContainEqual({ kind: 'model', model: 'response' });
});

it('extracts AGY PascalCase tool parameters, init model, step durations, and denied_actions', () => {
  expect(
    parseStructuredWorkerJsonlLine(
      'agy',
      JSON.stringify({
        event: 'init',
        init: { conversation_id: 'agy-nested-1', model: 'gemini-3-pro' },
      }),
    ),
  ).toEqual([
    { kind: 'session', sessionId: 'agy-nested-1' },
    { kind: 'model', model: 'gemini-3-pro' },
  ]);

  expect(
    parseStructuredWorkerJsonlLine(
      'agy',
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_type: 'tool',
          state: 'ACTIVE',
          tool_name: 'read_file',
          tool_info: {
            name: 'read_file',
            parameters: { AbsolutePath: '/workspace/apps/canvas-workspace/src/WorkerDispatchCard.tsx' },
          },
        },
      }),
    ),
  ).toEqual([
    {
      kind: 'tool_start',
      toolName: 'read_file',
      detail: '/workspace/apps/canvas-workspace/src/WorkerDispatchCard.tsx',
    },
  ]);

  expect(
    parseStructuredWorkerJsonlLine(
      'agy',
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_type: 'tool',
          state: 'DONE',
          tool_name: 'run_command',
          duration_seconds: 1.25,
          tool_info: {
            name: 'run_command',
            parameters: { CommandLine: 'gh pr checks 1429' },
          },
        },
      }),
    ),
  ).toEqual([
    {
      kind: 'tool_end',
      toolName: 'run_command',
      failed: false,
      detail: 'gh pr checks 1429',
      durationMs: 1250,
    },
  ]);

  expect(
    parseStructuredWorkerJsonlLine(
      'agy',
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'agy-nested-1',
          status: 'SUCCESS',
          response: '',
          denied_actions: [{ tool_name: 'run_command' }],
        },
      }),
    ),
  ).toEqual([
    { kind: 'session', sessionId: 'agy-nested-1' },
    { kind: 'result', text: '', isError: false, deniedActions: ['run_command'] },
  ]);
});

it('preserves AGY dangerousMode and structured steps across persistence restart and flags denied_actions as needs_attention', async () => {
  const { chmodSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'pulse-worker-agy-persist-'));
  const persistFile = join(dir, 'worker-snapshots.json');
  const bin = join(dir, 'fake-agy-denied.cjs');
  writeFileSync(
    bin,
    [
      '#!/usr/bin/env node',
      'const fs = require("node:fs");',
      'fs.readFileSync(0, "utf8");',
      'console.log(JSON.stringify({ event: "init", conversation_id: "agy-conv-persist", init: { model: "gemini-3-pro" } }));',
      'console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "tool", state: "ACTIVE", tool_name: "read_file", tool_info: { parameters: { Path: "src/app.ts" } } } }));',
      'console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "tool", state: "DONE", tool_name: "read_file", duration_seconds: 0.4, tool_info: {} } }));',
      'console.log(JSON.stringify({ event: "result", result: { conversation_id: "agy-conv-persist", status: "SUCCESS", response: "", denied_actions: [{ tool_name: "run_command" }] } }));',
    ].join('\n'),
    'utf8',
  );
  chmodSync(bin, 0o755);

  try {
    const mgr1 = createStructuredWorkerManager();
    mgr1.enablePersistence(persistFile);
    mgr1.start({
      dispatchId: 'w-agy-p1',
      ptySessionId: 'worker:w-agy-p1',
      agentType: 'agy',
      title: 'Review PRs',
      prompt: 'Inspect diff and run checks',
      cwd: dir,
      dangerousMode: true,
      commandOverride: bin,
    });

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && mgr1.isRunning('worker:w-agy-p1')) {
      await new Promise((r) => setTimeout(r, 30));
    }

    const snap = mgr1.getSnapshot('worker:w-agy-p1');
    expect(snap?.state).toBe('needs_attention');
    expect(snap?.model).toBe('gemini-3-pro');
    expect(snap?.resumable).toBe(true);
    expect(snap?.dangerousMode).toBe(true);
    expect(snap?.deniedActions).toEqual(['run_command']);
    expect(snap?.steps?.some((s) => s.toolName === 'read_file' && s.detail === 'src/app.ts' && s.durationMs === 400)).toBe(true);

    await new Promise((r) => setTimeout(r, 500));

    const mgr2 = createStructuredWorkerManager();
    mgr2.enablePersistence(persistFile);
    const restored = mgr2.getSnapshot('worker:w-agy-p1');
    expect(restored?.dangerousMode).toBe(true);
    expect(restored?.resumable).toBe(true);
    const takeover = mgr2.buildTakeoverCommand('worker:w-agy-p1');
    expect(takeover).toContain("--conversation 'agy-conv-persist'");
    expect(takeover).toContain('--dangerously-skip-permissions');

    // Legacy snapshot without explicit dangerousMode restores conservatively as false
    const legacyPersistFile = join(dir, 'legacy-snapshots.json');
    writeFileSync(
      legacyPersistFile,
      JSON.stringify([
        {
          dispatchId: 'w-legacy-1',
          ptySessionId: 'worker:w-legacy-1',
          agentType: 'agy',
          title: 'Legacy AGY worker',
          cwd: dir,
          cliSessionId: 'agy-legacy-conv',
          mode: 'structured',
          state: 'completed',
          startedAt: Date.now() - 1000,
          stepCount: 1,
          summaryLine: 'Done',
          logLines: [],
        },
      ]),
      'utf8',
    );
    const mgr3 = createStructuredWorkerManager();
    mgr3.enablePersistence(legacyPersistFile);
    expect(mgr3.getSnapshot('worker:w-legacy-1')?.dangerousMode).toBe(false);
    const legacyTakeover = mgr3.buildTakeoverCommand('worker:w-legacy-1');
    expect(legacyTakeover).toContain("--conversation 'agy-legacy-conv'");
    expect(legacyTakeover).not.toContain('--dangerously-skip-permissions');

    // Terminal hook summary updates also append to structured steps
    mgr3.markTakeoverConsumed('worker:w-legacy-1');
    mgr3.applyHookEvent({
      dispatchId: 'w-legacy-1',
      ptySessionId: 'worker:w-legacy-1',
      state: 'idle',
      ts: Date.now(),
      summaryLine: 'Finished follow-up in terminal',
    });
    expect(
      mgr3.getSnapshot('worker:w-legacy-1')?.steps?.some((s) => s.detail === 'Finished follow-up in terminal'),
    ).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('ignores a replayed hook without suppressing a later identical Worker reply', () => {
  const manager = createStructuredWorkerManager();
  const ptySessionId = 'worker:hook-replay';
  const dispatchId = 'hook-replay';
  manager.registerTerminalWorker({
    dispatchId,
    ptySessionId,
    agentType: 'codex',
    title: 'Check the totals',
    cwd: '/example',
  });
  const event = { dispatchId, ptySessionId, ts: 10, state: 'idle', summaryLine: 'Done' } as const;
  manager.applyHookEvent(event);
  manager.markTerminalInput(ptySessionId, '\r');
  manager.applyHookEvent({ ...event });
  manager.applyHookEvent({ ...event, ts: 11, dispatchId: 'other' });
  expect(manager.getSnapshot(ptySessionId)?.state).toBe('running');
  manager.applyHookEvent({ ...event, ts: 12 });
  manager.applyHookEvent({ ...event, ts: 11, summaryLine: 'stale' });
  expect(manager.getSnapshot(ptySessionId)?.steps?.map(step => step.detail)).toEqual(['Done', 'Done']);
});

it('records provider-reported dialogue once per turn without logging PTY keystrokes', () => {
  const manager = createStructuredWorkerManager();
  const id = { dispatchId: 'w-dialog', ptySessionId: 'worker:w-dialog' };
  const results: string[] = [];
  manager.onDidFinish(snapshot => results.push(snapshot.finalResult ?? ''));
  manager.registerTerminalWorker({
    ...id, agentType: 'codex', title: 'Review', cwd: '/example', interactive: true,
    sessionId: 'main', prompt: 'review', notifyOnComplete: true,
  });
  const turn = { ...id, state: 'idle', ts: 1, turnId: 'turn-1', reply: 'done', prompt: 'review' } as const;
  manager.applyHookEvent(turn);
  manager.applyHookEvent({ ...turn, ts: 2 });
  manager.recordTerminalFollowUp(id.ptySessionId, 'retry');
  manager.applyHookEvent({ ...turn, prompt: 'retry', turnId: 'turn-2', ts: 3 });
  manager.markTerminalInput(id.ptySessionId, 'raw keys\\r');
  manager.applyHookEvent({ ...turn, prompt: 'from terminal', turnId: 'turn-3', ts: 4 });
  expect(results).toEqual(['done', 'done', 'done']);
  expect(manager.getSnapshot(id.ptySessionId)?.steps?.map(step => [step.speaker, step.detail])).toEqual([
    ['assistant', 'done'],
    ['user', 'retry'],
    ['assistant', 'done'],
    ['user', 'from terminal'],
    ['assistant', 'done'],
  ]);
  manager.markTerminalExited(id.ptySessionId, 0);
  expect(manager.prepareTakeover(id.ptySessionId)).toBeNull();
  expect(manager.sendFollowUp(id.ptySessionId, 'restart').ok).toBe(false);
});

it('preserves Claude terminal input when the watcher only sees Stop', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { prepareWorkerPtyHooks } = await import('./worker-hooks.js');
  const dir = mkdtempSync(join(tmpdir(), 'worker-hook-'));
  try {
    const dispatchId = 'w-cc-test';
    const ptySessionId = 'worker:w-cc-test';
    const hooks = prepareWorkerPtyHooks('claude-code', dispatchId, ptySessionId, dir, true);
    const settings = JSON.parse(readFileSync(hooks.claudeSettingsFile!, 'utf8'));
    const emit = (name: string, sessionId: string) => {
      const hook = settings.hooks[name][0].hooks[0];
      expect(hook.async).toBe(false);
      execFileSync(process.execPath, [join(dir, dispatchId + '.claude-stop.mjs')], {
        input: JSON.stringify({
          session_id: sessionId,
          hook_event_name: name,
          ...(name === 'Stop' ? { last_assistant_message: 'done' } : { prompt: 'next' }),
        }),
      });
      return JSON.parse(readFileSync(hooks.stateFile, 'utf8'));
    };
    const manager = createStructuredWorkerManager();
    manager.registerTerminalWorker({
      dispatchId, ptySessionId, agentType: 'claude-code', title: 'run', cwd: dir, interactive: true,
    });
    emit('UserPromptSubmit', 'cli');
    const stop = emit('Stop', 'cli');
    manager.applyHookEvent(stop);
    manager.applyHookEvent(stop);
    expect(manager.getSnapshot(ptySessionId)?.steps?.map(step => step.detail)).toEqual(['next', 'done']);
    expect(emit('Stop', 'cli').prompt).toBe('');
    emit('UserPromptSubmit', 'cli');
    expect(emit('Stop', 'other').prompt).toBe('');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('ignores auxiliary Codex title turns before and after the interactive thread binds', async () => {
  const { execFileSync } = await import('node:child_process');
  const { existsSync, mkdtempSync, readFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { prepareWorkerPtyHooks } = await import('./worker-hooks.js');
  const dir = mkdtempSync(join(tmpdir(), 'codex-views-'));
  try {
    const hooks = prepareWorkerPtyHooks('codex', 'w-test', 'worker:w-test', dir, true, 'review');
    const notify = (thread: string, prompt: string) => execFileSync(process.execPath, [
      hooks.codexNotifyCommand!.at(-1)!,
      JSON.stringify({
        type: 'agent-turn-complete', 'thread-id': thread, 'turn-id': prompt,
        'input-messages': [prompt], 'last-assistant-message': 'done',
      }),
    ]);
    notify('other', 'generate title');
    expect(existsSync(hooks.stateFile)).toBe(false);
    notify('main', 'review');
    notify('other', 'generate title');
    expect(JSON.parse(readFileSync(hooks.stateFile, 'utf8'))).toMatchObject({
      codexSessionId: 'main', prompt: 'review',
    });
    notify('main', 'check again');
    expect(JSON.parse(readFileSync(hooks.stateFile, 'utf8')).prompt).toBe('check again');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('normalizes persisted idle terminal workers to exited across host restarts', async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'worker-idle-restart-'));
  const persistFile = join(dir, 'worker-snapshots.json');
  try {
    writeFileSync(
      persistFile,
      JSON.stringify([
        {
          dispatchId: 'w-cc-idle1',
          ptySessionId: 'worker:w-cc-idle1',
          agentType: 'claude-code',
          title: 'Interactive Claude task',
          cwd: dir,
          cliSessionId: 'claude-sess-1',
          mode: 'terminal',
          interactive: true,
          state: 'idle',
          startedAt: 1000,
          updatedAt: 2000,
          stepCount: 1,
          logLines: [],
        },
      ]),
      'utf8',
    );
    const mgr = createStructuredWorkerManager();
    mgr.enablePersistence(persistFile);
    const restored = mgr.getSnapshot('worker:w-cc-idle1');
    expect(restored?.state).toBe('exited');
    expect(restored?.finishedAt).toBe(2000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('aggregates same-batch completions, emits partial timeout for stragglers, silences user takeover, and relays abnormal exits', async () => {
  const mgr = createStructuredWorkerManager();
  mgr.setBatchPartialTimeoutMs(40);
  const batches: Array<{
    partialTimeout: boolean;
    completed: string[];
    stillRunning: string[];
  }> = [];
  mgr.onDidRelayBatch((ev) => {
    batches.push({
      partialTimeout: ev.partialTimeout,
      completed: ev.completed.map((s) => s.dispatchId),
      stillRunning: ev.stillRunning.map((s) => s.dispatchId),
    });
  });

  // 1. Two workers in same batch: first finishes -> waits; second finishes -> 1 combined relay
  mgr.registerTerminalWorker({
    dispatchId: 'w-b1',
    ptySessionId: 'worker:w-b1',
    agentType: 'codex',
    title: 'Task 1',
    cwd: '/tmp',
    sessionId: 'sess-b',
    batchId: 'batch-1',
    notifyOnComplete: true,
    interactive: true,
  });
  mgr.registerTerminalWorker({
    dispatchId: 'w-b2',
    ptySessionId: 'worker:w-b2',
    agentType: 'claude-code',
    title: 'Task 2',
    cwd: '/tmp',
    sessionId: 'sess-b',
    batchId: 'batch-1',
    notifyOnComplete: true,
    interactive: true,
  });
  mgr.applyHookEvent({
    dispatchId: 'w-b1',
    ptySessionId: 'worker:w-b1',
    state: 'idle',
    ts: 100,
    reply: 'Result 1',
  });
  expect(batches).toHaveLength(0);
  mgr.applyHookEvent({
    dispatchId: 'w-b2',
    ptySessionId: 'worker:w-b2',
    state: 'idle',
    ts: 200,
    reply: 'Result 2',
  });
  expect(batches).toEqual([
    { partialTimeout: false, completed: ['w-b1', 'w-b2'], stillRunning: [] },
  ]);

  // 2. Partial timeout reports completed worker while straggler is still running
  batches.length = 0;
  mgr.registerTerminalWorker({
    dispatchId: 'w-t1',
    ptySessionId: 'worker:w-t1',
    agentType: 'codex',
    title: 'Fast task',
    cwd: '/tmp',
    sessionId: 'sess-b',
    batchId: 'batch-2',
    notifyOnComplete: true,
    interactive: true,
  });
  mgr.registerTerminalWorker({
    dispatchId: 'w-t2',
    ptySessionId: 'worker:w-t2',
    agentType: 'agy',
    title: 'Slow task',
    cwd: '/tmp',
    sessionId: 'sess-b',
    batchId: 'batch-2',
    notifyOnComplete: true,
    interactive: true,
  });
  mgr.applyHookEvent({
    dispatchId: 'w-t1',
    ptySessionId: 'worker:w-t1',
    state: 'idle',
    ts: 300,
    reply: 'Fast done',
  });
  await new Promise((r) => setTimeout(r, 70));
  expect(batches).toEqual([
    { partialTimeout: true, completed: ['w-t1'], stillRunning: ['w-t2'] },
  ]);
  // Straggler crashes with exit code 1 -> relays abnormal exit without repeating w-t1
  mgr.markTerminalExited('worker:w-t2', 1);
  expect(batches).toHaveLength(2);
  expect(batches[1]).toEqual({ partialTimeout: false, completed: ['w-t2'], stillRunning: [] });

  // 3. User takeover silences batch relay until @Worker restores router ownership
  batches.length = 0;
  mgr.recordTerminalFollowUp('worker:w-b1', 'user direct question', 'user');
  mgr.applyHookEvent({
    dispatchId: 'w-b1',
    ptySessionId: 'worker:w-b1',
    state: 'idle',
    ts: 400,
    reply: 'Direct reply to user',
  });
  expect(batches).toHaveLength(0);
  mgr.setControlOwner('worker:w-b1', 'router');
  mgr.applyHookEvent({
    dispatchId: 'w-b1',
    ptySessionId: 'worker:w-b1',
    state: 'idle',
    ts: 500,
    reply: 'Reply after router reclaim',
  });
  expect(batches).toEqual([{ partialTimeout: false, completed: ['w-b1'], stillRunning: [] }]);
});

it('tails interactive worker transcripts chronologically across tool hooks and deduplicates final Stop reply', async () => {
  const { appendFileSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'worker-transcript-tail-'));
  const transcriptPath = join(dir, 'transcript.jsonl');
  try {
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({ source: 'MODEL', type: 'THOUGHT', content: 'First, read context.tsx' }),
        JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Inspecting context.tsx now.' }),
      ].join('\n') + '\n',
      'utf8',
    );
    const mgr = createStructuredWorkerManager();
    const id = { dispatchId: 'w-tail-1', ptySessionId: 'worker:w-tail-1' };
    mgr.registerTerminalWorker({
      ...id,
      agentType: 'agy',
      title: 'Fix syncState',
      cwd: dir,
      interactive: true,
      prompt: 'Fix syncState',
    });

    // Tool starts after initial thinking + text -> thinking/text drained first
    mgr.applyHookEvent({
      ...id,
      state: 'running',
      ts: 100,
      transcriptPath,
      toolEvent: { toolId: 't1', phase: 'start', toolName: 'read_file', detail: 'context.tsx' },
    });
    mgr.applyHookEvent({
      ...id,
      state: 'running',
      ts: 150,
      transcriptPath,
      toolEvent: { toolId: 't1', phase: 'end', toolName: 'read_file' },
    });

    // Second round of thinking + final reply written after tool completes
    appendFileSync(
      transcriptPath,
      [
        JSON.stringify({ source: 'MODEL', type: 'THOUGHT', content: 'Found missing syncState check' }),
        JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Fixed context.tsx and all tests pass.' }),
      ].join('\n') + '\n',
      'utf8',
    );
    mgr.applyHookEvent({
      ...id,
      state: 'idle',
      ts: 200,
      transcriptPath,
      reply: 'Fixed context.tsx and all tests pass.',
    });

    const snap = mgr.getSnapshot(id.ptySessionId)!;
    expect(
      (snap.steps ?? []).map((step) => [step.kind, step.speaker ?? null, step.detail ?? step.toolName]),
    ).toEqual([
      ['thinking', null, 'First, read context.tsx'],
      ['text', 'assistant', 'Inspecting context.tsx now.'],
      ['tool', null, 'context.tsx'],
      ['thinking', null, 'Found missing syncState check'],
      ['text', 'assistant', 'Fixed context.tsx and all tests pass.'],
    ]);
    mgr.stop(id.ptySessionId, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('keeps stepSeq monotonic past MAX_STEPS, preserves controlOwner on approval, and flushes batches on rebind/takeover/stop/input', () => {
  const mgr = createStructuredWorkerManager();
  const batches: Array<{ batchId?: string; completed: string[]; stillRunning: string[] }> = [];
  mgr.onDidRelayBatch((ev) => {
    batches.push({
      batchId: ev.batchId,
      completed: ev.completed.map((s) => s.dispatchId),
      stillRunning: ev.stillRunning.map((s) => s.dispatchId),
    });
  });

  // 1. Approval transitions needs_attention -> running without flipping controlOwner or adding user bubble
  mgr.registerTerminalWorker({
    dispatchId: 'w-appr',
    ptySessionId: 'worker:w-appr',
    agentType: 'claude-code',
    title: 'Approval worker',
    cwd: '/tmp',
    batchId: 'b-appr',
    notifyOnComplete: true,
    interactive: true,
  });
  mgr.applyHookEvent({
    dispatchId: 'w-appr',
    ptySessionId: 'worker:w-appr',
    state: 'needs_attention',
    ts: 10,
    attentionPrompt: 'Allow pnpm test?',
  });
  let snap = mgr.getSnapshot('worker:w-appr')!;
  expect(snap.state).toBe('needs_attention');
  expect(snap.attentionPrompt).toBe('Allow pnpm test?');
  expect(batches).toHaveLength(0); // Interactive needs_attention never wakes Router

  mgr.markTerminalApproval('worker:w-appr');
  snap = mgr.getSnapshot('worker:w-appr')!;
  expect(snap.state).toBe('running');
  expect(snap.attentionPrompt).toBeUndefined();
  expect(snap.controlOwner).toBe('router');
  expect((snap.steps ?? []).filter((s) => s.speaker === 'user')).toHaveLength(0);

  // Also works via markTerminalInput(..., 'approval')
  mgr.applyHookEvent({
    dispatchId: 'w-appr',
    ptySessionId: 'worker:w-appr',
    state: 'needs_attention',
    ts: 20,
    attentionPrompt: 'Allow rm?',
  });
  mgr.markTerminalInput('worker:w-appr', 'y', 'user', 'approval');
  expect(mgr.getSnapshot('worker:w-appr')?.state).toBe('running');
  expect(mgr.getSnapshot('worker:w-appr')?.controlOwner).toBe('router');

  // 2. stepSeq stays monotonic even after >80 steps evict old entries
  for (let i = 0; i < 85; i++) {
    mgr.applyHookEvent({
      dispatchId: 'w-appr',
      ptySessionId: 'worker:w-appr',
      state: 'running',
      ts: 100 + i,
      toolEvent: { toolId: `t-${i}`, phase: 'start', toolName: 'Bash', detail: `cmd ${i}` },
    });
  }
  snap = mgr.getSnapshot('worker:w-appr')!;
  expect(snap.steps?.length).toBe(80);
  expect(snap.stepSeq).toBeGreaterThanOrEqual(85);

  // 3. rebindBatch evicts stale pending entry and flushes old batch siblings immediately
  mgr.registerTerminalWorker({
    dispatchId: 'w-rb1',
    ptySessionId: 'worker:w-rb1',
    agentType: 'claude-code',
    title: 'Sibling 1',
    cwd: '/tmp',
    batchId: 'b-old',
    notifyOnComplete: true,
    interactive: true,
  });
  mgr.registerTerminalWorker({
    dispatchId: 'w-rb2',
    ptySessionId: 'worker:w-rb2',
    agentType: 'claude-code',
    title: 'Sibling 2',
    cwd: '/tmp',
    batchId: 'b-old',
    notifyOnComplete: true,
    interactive: true,
  });
  mgr.applyHookEvent({
    dispatchId: 'w-rb1',
    ptySessionId: 'worker:w-rb1',
    state: 'idle',
    ts: 200,
    reply: 'Sibling 1 done',
  });
  expect(batches).toHaveLength(0);
  mgr.rebindBatch('worker:w-rb2', 'b-new');
  expect(mgr.getSnapshot('worker:w-rb2')?.batchId).toBe('b-new');
  expect(batches).toEqual([{ batchId: 'b-old', completed: ['w-rb1'], stillRunning: [] }]);

  // 4. stop() flushes remaining completed siblings in a batch
  batches.length = 0;
  mgr.registerTerminalWorker({
    dispatchId: 'w-st1',
    ptySessionId: 'worker:w-st1',
    agentType: 'agy',
    title: 'Stop sibling 1',
    cwd: '/tmp',
    batchId: 'b-stop',
    notifyOnComplete: true,
    interactive: true,
  });
  mgr.registerTerminalWorker({
    dispatchId: 'w-st2',
    ptySessionId: 'worker:w-st2',
    agentType: 'agy',
    title: 'Stop sibling 2',
    cwd: '/tmp',
    batchId: 'b-stop',
    notifyOnComplete: true,
    interactive: true,
  });
  mgr.applyHookEvent({
    dispatchId: 'w-st1',
    ptySessionId: 'worker:w-st1',
    state: 'idle',
    ts: 300,
    reply: 'Done 1',
  });
  expect(batches).toHaveLength(0);
  mgr.stop('worker:w-st2');
  expect(batches).toEqual([{ batchId: 'b-stop', completed: ['w-st1'], stillRunning: [] }]);

  // 5. markTakeoverConsumed flips controlOwner to 'user' and flushes siblings; markTerminalResumed resets exited worker
  batches.length = 0;
  mgr.markTerminalExited('worker:w-rb2', 1);
  expect(mgr.getSnapshot('worker:w-rb2')?.state).toBe('exited');
  mgr.markTerminalResumed('worker:w-rb2', 'router');
  expect(mgr.getSnapshot('worker:w-rb2')?.state).toBe('running');
  expect(mgr.getSnapshot('worker:w-rb2')?.finishedAt).toBeUndefined();
  expect(mgr.getSnapshot('worker:w-rb2')?.controlOwner).toBe('router');

  mgr.markTakeoverConsumed('worker:w-rb2');
  expect(mgr.getSnapshot('worker:w-rb2')?.controlOwner).toBe('user');
});

it('handles interactive empty-reply idle, AGY cliSessionId binding, prompt-before-transcript turn ordering, late transcript creation, and Codex rollout resolver', async () => {
  const { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'worker-interactive-align-'));
  try {
    const mgr = createStructuredWorkerManager();
    const finished: string[] = [];
    mgr.onDidFinish((s) => finished.push(`${s.dispatchId}:${s.state}`));

    // 1. AGY cliSessionId binding + empty-reply idle turn transition + late transcript creation + prompt-before-drain
    const lateTranscript = join(dir, 'late-agy.jsonl');
    mgr.registerTerminalWorker({
      dispatchId: 'w-agy-int',
      ptySessionId: 'worker:w-agy-int',
      agentType: 'agy',
      title: 'AGY interactive',
      cwd: dir,
      interactive: true,
      prompt: 'Initial task',
      notifyOnComplete: true,
    });
    // First hook arrives BEFORE transcript file exists on disk
    mgr.applyHookEvent({
      dispatchId: 'w-agy-int',
      ptySessionId: 'worker:w-agy-int',
      state: 'running',
      ts: 100,
      cliSessionId: 'agy-conv-live',
      transcriptPath: lateTranscript,
      prompt: 'Initial task',
    });
    expect(mgr.getSnapshot('worker:w-agy-int')?.cliSessionId).toBe('agy-conv-live');
    expect(mgr.getSnapshot('worker:w-agy-int')?.resumable).toBe(true);

    // Transcript file is created later; turn 1 finishes with empty reply (tool-only turn) -> emits finish once
    writeFileSync(
      lateTranscript,
      `${JSON.stringify({ source: 'MODEL', type: 'THOUGHT', content: 'Turn 1 thought' })}\n`,
      'utf8',
    );
    mgr.applyHookEvent({
      dispatchId: 'w-agy-int',
      ptySessionId: 'worker:w-agy-int',
      state: 'idle',
      ts: 200,
      transcriptPath: lateTranscript,
      reply: '',
    });
    expect(finished).toEqual(['w-agy-int:idle']);
    // Repeated empty idle with no turn transition should NOT double-fire emitFinished
    mgr.applyHookEvent({
      dispatchId: 'w-agy-int',
      ptySessionId: 'worker:w-agy-int',
      state: 'idle',
      ts: 250,
      transcriptPath: lateTranscript,
      reply: '',
    });
    expect(finished).toEqual(['w-agy-int:idle']);

    // Turn 2: new prompt + new transcript thought arrive together -> prompt increments turnCount BEFORE drain
    appendFileSync(
      lateTranscript,
      `${JSON.stringify({ source: 'MODEL', type: 'THOUGHT', content: 'Turn 2 thought' })}\n`,
      'utf8',
    );
    mgr.applyHookEvent({
      dispatchId: 'w-agy-int',
      ptySessionId: 'worker:w-agy-int',
      state: 'idle',
      ts: 300,
      transcriptPath: lateTranscript,
      prompt: 'Second turn',
      reply: 'Done turn 2',
    });
    const agySteps = mgr.getSnapshot('worker:w-agy-int')?.steps ?? [];
    const thoughts = agySteps.filter((s) => s.kind === 'thinking');
    expect(thoughts).toHaveLength(2);
    expect(thoughts[0].turn).toBe(1);
    expect(thoughts[1].turn).toBe(2);
    mgr.stop('worker:w-agy-int', true);

    // 2. Codex interactive rollout resolver binds sessionId and streams thinking/text/tool steps
    const codexHome = join(dir, 'codex-home');
    const dayDir = join(codexHome, 'sessions', '2026', '12', '30');
    mkdirSync(dayDir, { recursive: true });
    const rolloutPath = join(dayDir, 'rollout-2026-12-30T12-00-00-33333333-3333-3333-3333-333333333333.jsonl');
    writeFileSync(
      rolloutPath,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: '33333333-3333-3333-3333-333333333333' } }),
        JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text: 'Fix bug\n\n<!-- pulse-session:pulse-worker-cdx1 -->' }] } }),
        JSON.stringify({ type: 'response_item', payload: { type: 'reasoning', summary: [{ text: 'Inspecting files' }] } }),
        JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', arguments: JSON.stringify({ command: 'pnpm test' }) } }),
        JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: 'ok' } }),
        JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ text: 'All tests pass.' }] } }),
      ].join('\n') + '\n',
      'utf8',
    );
    mgr.registerTerminalWorker({
      dispatchId: 'w-cdx-live',
      ptySessionId: 'worker:w-cdx-live',
      agentType: 'codex',
      title: 'Codex interactive',
      cwd: dir,
      interactive: true,
      prompt: 'Fix bug',
      codexSessionMarker: 'pulse-worker-cdx1',
      codexHome,
    });
    const cdxSnap = mgr.getSnapshot('worker:w-cdx-live')!;
    expect(cdxSnap.codexSessionId).toBe('33333333-3333-3333-3333-333333333333');
    expect(cdxSnap.resumable).toBe(true);
    expect(cdxSnap.steps?.map((s) => [s.kind, s.toolName ?? s.detail, s.status])).toEqual([
      ['thinking', 'Inspecting files', 'done'],
      ['tool', 'Bash', 'done'],
      ['text', 'All tests pass.', 'done'],
    ]);
    mgr.stop('worker:w-cdx-live', true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('sets needs_attention on structured deniedActions even when result text is non-empty', async () => {
  const { chmodSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'pulse-denied-with-text-'));
  const bin = join(dir, 'fake-agy-denied-text.cjs');
  writeFileSync(
    bin,
    [
      '#!/usr/bin/env node',
      'const fs = require("node:fs");',
      'fs.readFileSync(0, "utf8");',
      'console.log(JSON.stringify({ event: "result", result: { conversation_id: "agy-conv-dt", status: "SUCCESS", response: "I could not run pnpm test because permission was denied.", denied_actions: [{ tool_name: "run_command" }] } }));',
    ].join('\n'),
    'utf8',
  );
  chmodSync(bin, 0o755);
  try {
    const mgr = createStructuredWorkerManager();
    mgr.start({
      dispatchId: 'w-agy-dt',
      ptySessionId: 'worker:w-agy-dt',
      agentType: 'agy',
      title: 'Denied with text',
      prompt: 'Run tests',
      cwd: dir,
      commandOverride: bin,
    });
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && mgr.isRunning('worker:w-agy-dt')) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const snap = mgr.getSnapshot('worker:w-agy-dt')!;
    expect(snap.state).toBe('needs_attention');
    expect(snap.deniedActions).toEqual(['run_command']);
    expect(snap.attentionPrompt).toContain('run_command');
    expect(snap.finalResult).toBe('I could not run pnpm test because permission was denied.');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('discovers AGY transcript on disk when hooks do not fire and drains updates on scrollback poll', async () => {
  const { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'pulse-agy-disk-'));
  const agyHome = join(dir, 'agy-home');
  const prevHome = process.env.AGY_CLI_HOME;
  process.env.AGY_CLI_HOME = agyHome;
  const projectDir = join(dir, 'repo');
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(join(agyHome, 'cache'), { recursive: true });
  const convId = '11111111-2222-4333-8444-555555555555';
  const transcriptDir = join(agyHome, 'brain', convId, '.system_generated', 'logs');
  const transcriptPath = join(transcriptDir, 'transcript.jsonl');
  try {
    const mgr = createStructuredWorkerManager();
    mgr.registerTerminalWorker({
      dispatchId: 'w-agy-disk',
      ptySessionId: 'worker:w-agy-disk',
      agentType: 'agy',
      title: 'AGY disk fallback',
      cwd: projectDir,
      interactive: true,
      prompt: 'Benchmark gateway',
      agySessionBaseline: { sessionIds: [] },
    });

    // Simulate AGY creating its session and transcript after spawn without firing any hook.
    mkdirSync(transcriptDir, { recursive: true });
    writeFileSync(
      join(agyHome, 'cache', 'last_conversations.json'),
      JSON.stringify({ [projectDir]: convId }),
      'utf8',
    );
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({ source: 'MODEL', type: 'THOUGHT', content: 'Measuring gateway TTFB' })}\n`,
      'utf8',
    );

    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && !mgr.getSnapshot('worker:w-agy-disk')?.cliSessionId) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(mgr.getSnapshot('worker:w-agy-disk')?.cliSessionId).toBe(convId);

    appendFileSync(
      transcriptPath,
      `${JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Gateway latency is 475ms.' })}\n`,
      'utf8',
    );
    const encoded = mgr.getEncodedScrollback('worker:w-agy-disk');
    const decoded = encoded ? decodeStructuredWorkerSnapshot(encoded) : null;
    expect(decoded?.steps?.some((s) => s.kind === 'thinking' && s.detail === 'Measuring gateway TTFB')).toBe(true);
    expect(decoded?.steps?.some((s) => s.kind === 'text' && s.detail === 'Gateway latency is 475ms.')).toBe(true);
    expect(decoded?.finalResult).toBe('Gateway latency is 475ms.');

    mgr.stop('worker:w-agy-disk', true);
  } finally {
    if (prevHome === undefined) delete process.env.AGY_CLI_HOME;
    else process.env.AGY_CLI_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  }
});
