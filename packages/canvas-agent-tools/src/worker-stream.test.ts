import { describe, expect, it } from 'vitest';
import {
  buildStructuredWorkerSpec,
  decodeStructuredWorkerSnapshot,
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

  it('parses Claude Code and Codex JSONL stream events into normalized deltas', () => {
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
  });

  it('runs a real child process emitting stream-json, tracks steps/result, encodes scrollback, and plans --resume takeover', async () => {
    const mgr = createStructuredWorkerManager();
    const fakeCliScript = [
      'const fs = require("node:fs");',
      'const prompt = fs.readFileSync(0, "utf8").trim();',
      'console.log(JSON.stringify({ type: "assistant", session_id: "real-cc-99", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "pnpm test" } }] } }));',
      'console.log(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", is_error: false }] } }));',
      'console.log(JSON.stringify({ type: "result", is_error: false, result: "Done: " + prompt }));',
    ].join(' ');

    // Use a tiny node script via env override? buildStructuredWorkerSpec passes claude flags to commandOverride.
    // Instead, test with `sh` or a temp executable script so node doesn't reject `-p --output-format`.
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

      const encoded = mgr.getEncodedScrollback('worker:w-cc-test01');
      const decoded = decodeStructuredWorkerSnapshot(encoded ?? undefined);
      expect(decoded?.finalResult).toBe('Done: verify worker stream');
      expect(decoded?.stepCount).toBe(1);

      const takeover = mgr.buildTakeoverCommand('worker:w-cc-test01');
      expect(takeover).toContain("--resume 'real-cc-99'");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
