import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildWorkerDispatchIds,
  formatWorkerSubmission,
  formatWorkerSubmissionParts,
  buildWorkerMentionPromptGuidance,
  parseWorkerMentions,
  planWorkerLaunchCommand,
  stripAnsiControlChars,
  summarizeWorkerTerminalOutput,
} from './worker-dispatch.js';
import {
  cleanupWorkerHookFiles,
  ensureAgyWorkerHook,
  ensureManagedWorkspaceTrustedForClaude,
  prepareInteractiveWorker,
  prepareWorkerPtyHooks,
} from './worker-hooks.js';
import { createStructuredWorkerManager } from './worker-stream.js';

describe('worker-dispatch helpers', () => {
  it('separates the Codex submit key from pasted lines and preserves other CLIs', () => {
    expect(formatWorkerSubmission('codex', '检查\n边界')).toBe('\x1b[200~检查\n边界\x1b[201~\r');
    expect(formatWorkerSubmission('codex', 'a\x1b[201~b')).toBe('\x1b[200~a[201~b\x1b[201~\r');
    expect(formatWorkerSubmission('codex', '')).toBe('\r');
    expect(formatWorkerSubmission('claude-code', 'one')).toBe('one\r');
    expect(formatWorkerSubmission('codex', 'y', 'needs_attention')).toBe('y\r');
    expect(formatWorkerSubmission('agy', 'two')).toBe('two\r');
    expect(formatWorkerSubmissionParts('codex', '检查\n边界')).toEqual({
      body: '\x1b[200~检查\n边界\x1b[201~',
      submit: '\r',
    });
    expect(formatWorkerSubmissionParts('claude-code', 'one')).toEqual({ body: 'one', submit: '\r' });
    expect(formatWorkerSubmissionParts('agy', '')).toEqual({ submit: '\r' });
  });

  it('passes -i to interactive agy workers and pre-trusts managed canvas workspaces for claude-code and agy', () => {
    const agyLaunch = prepareInteractiveWorker('agy', { dispatchId: 'w-agy-1', ptySessionId: 'worker:w-agy-1' }, 'Review flow');
    expect(agyLaunch.command).toBe('agy');
    expect(agyLaunch.args).toEqual(['-i', 'Review flow']);
    expect(agyLaunch.env?.PULSE_WORKER_AGY_HOOK_SCRIPT).toContain('w-agy-1.agy-hook.mjs');
    cleanupWorkerHookFiles('w-agy-1');

    const managedAgyCwd = join(process.env.HOME || '', '.pulse-coder', 'canvas', 'ws-agy-managed');
    if (process.env.HOME) {
      const agyManagedLaunch = prepareInteractiveWorker(
        'agy',
        { dispatchId: 'w-agy-2', ptySessionId: 'worker:w-agy-2' },
        'Review flow',
        'ws-agy-managed',
        managedAgyCwd,
      );
      expect(agyManagedLaunch.args).toEqual([
        '--settings',
        JSON.stringify({ trustedWorkspaces: [managedAgyCwd] }),
        '-i',
        'Review flow',
      ]);
      cleanupWorkerHookFiles('w-agy-2');
    }

    const fakeHome = mkdtempSync(join(tmpdir(), 'pulse-claude-trust-'));
    try {
      const managedCwd = join(fakeHome, '.pulse-coder', 'canvas', 'ws-123');
      const externalCwd = join(fakeHome, 'projects', 'other-repo');
      expect(ensureManagedWorkspaceTrustedForClaude(externalCwd, fakeHome)).toBe(false);
      expect(ensureManagedWorkspaceTrustedForClaude(managedCwd, fakeHome)).toBe(true);
      const saved = JSON.parse(readFileSync(join(fakeHome, '.claude.json'), 'utf-8'));
      expect(saved.projects[managedCwd].hasTrustDialogAccepted).toBe(true);
      expect(ensureManagedWorkspaceTrustedForClaude(managedCwd, fakeHome)).toBe(false);
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('generates deterministic dispatchId, ptySessionId, and CLI binding ids', () => {
    const cc = buildWorkerDispatchIds('claude-code');
    expect(cc.dispatchId).toMatch(/^w-cc-[0-9a-f]{6}$/);
    expect(cc.ptySessionId).toBe(`worker:${cc.dispatchId}`);
    expect(cc.cliSessionId).toBeTruthy();
    expect(cc.codexSessionMarker).toBeUndefined();

    const cdx = buildWorkerDispatchIds('codex');
    expect(cdx.dispatchId).toMatch(/^w-cdx-[0-9a-f]{6}$/);
    expect(cdx.ptySessionId).toBe(`worker:${cdx.dispatchId}`);
    expect(cdx.cliSessionId).toBeUndefined();
    expect(cdx.codexSessionMarker).toMatch(/^pulse-worker-[0-9a-f]{6}$/);

    const agy = buildWorkerDispatchIds('agy');
    expect(agy.dispatchId).toMatch(/^w-agy-[0-9a-f]{6}$/);
    expect(agy.ptySessionId).toBe(`worker:${agy.dispatchId}`);
    expect(agy.cliSessionId).toBeUndefined();
    expect(agy.codexSessionMarker).toBeUndefined();
  });

  it('plans fresh and resume launch commands for claude-code, codex, and agy', () => {
    const ccFresh = planWorkerLaunchCommand({
      agentType: 'claude-code',
      cliSessionId: 'uuid-123',
      prompt: "fix 'quoted' bug",
    });
    expect('commandLine' in ccFresh && ccFresh.commandLine).toContain(
      "claude --session-id 'uuid-123' 'fix '\\''quoted'\\'' bug'",
    );

    const ccResume = planWorkerLaunchCommand({
      agentType: 'claude-code',
      cliSessionId: 'uuid-123',
      resume: true,
    });
    expect('commandLine' in ccResume && ccResume.commandLine).toContain(
      "claude --resume 'uuid-123'",
    );

    const cdxFresh = planWorkerLaunchCommand({
      agentType: 'codex',
      codexSessionMarker: 'mk-1',
      prompt: 'run tests',
    });
    expect('commandLine' in cdxFresh && cdxFresh.commandLine).toContain(
      'shell_environment_policy.set.PULSE_CANVAS_WORKSPACE_ID',
    );
    expect('commandLine' in cdxFresh && cdxFresh.commandLine).toContain(
      '<!-- pulse-session:mk-1 -->',
    );

    const cdxResume = planWorkerLaunchCommand({
      agentType: 'codex',
      codexSessionId: 'thread-99',
      resume: true,
    });
    expect('commandLine' in cdxResume && cdxResume.commandLine).toContain("resume 'thread-99'");

    expect(planWorkerLaunchCommand({ agentType: 'codex', resume: true })).toEqual({
      error: 'missing-session-id',
    });

    const agyFresh = planWorkerLaunchCommand({
      agentType: 'agy',
      prompt: 'fix tests',
      dangerousMode: true,
    });
    expect('commandLine' in agyFresh && agyFresh.commandLine).toContain(
      "agy --dangerously-skip-permissions 'fix tests'",
    );

    const agyResume = planWorkerLaunchCommand({
      agentType: 'agy',
      cliSessionId: 'conv-42',
      resume: true,
      dangerousMode: true,
    });
    expect('commandLine' in agyResume && agyResume.commandLine).toContain(
      "agy --conversation 'conv-42' --dangerously-skip-permissions",
    );

    expect(planWorkerLaunchCommand({ agentType: 'agy', resume: true })).toEqual({
      error: 'missing-session-id',
    });
  });

  it('supports promptFile for long prompts and strips ANSI escape codes', () => {
    const plan = planWorkerLaunchCommand({
      agentType: 'claude-code',
      cliSessionId: 'uuid-456',
      promptFile: '/tmp/task.md',
    });
    expect('commandLine' in plan && plan.commandLine).toContain("__prompt=$(cat '/tmp/task.md')");
    expect('commandLine' in plan && plan.commandLine).toContain(
      'claude --session-id \'uuid-456\' "$__prompt"',
    );

    const clean = stripAnsiControlChars('\x1b[32m✓ passed\x1b[0m\r\n\x1b]0;title\x07done');
    expect(clean).toBe('✓ passed\ndone');
  });

  it('parses built-in worker type and active session @-mentions and builds routing guidance', () => {
    const text =
      '请 @[worker:type:claude-code|Claude Code] 和 @[worker:type:agy|Antigravity%20(agy)] 修 bug，同时让 @[worker:session:worker:w-cdx-abc123|codex|补单测] 跑一下测试';
    const mentions = parseWorkerMentions(text);
    expect(mentions).toEqual([
      { kind: 'type', agentType: 'claude-code', label: 'Claude Code' },
      { kind: 'type', agentType: 'agy', label: 'Antigravity (agy)' },
      { kind: 'session', ptySessionId: 'worker:w-cdx-abc123', agentType: 'codex', label: '补单测' },
    ]);
    const guidance = buildWorkerMentionPromptGuidance(text);
    expect(guidance).toContain('worker_dispatch');
    expect(guidance).toContain('agentType: "claude-code"');
    expect(guidance).toContain('agentType: "agy"');
    expect(guidance).toContain('worker_send');
    expect(guidance).toContain('ptySessionId: "worker:w-cdx-abc123"');
    expect(buildWorkerMentionPromptGuidance('plain message without mentions')).toBeNull();
  });

  it('summarizes worker PTY output and classifies live lifecycle states', () => {
    expect(summarizeWorkerTerminalOutput('', true).state).toBe('starting');

    const running = summarizeWorkerTerminalOutput(
      '\x1b[2m──────────\x1b[0m\r\nEditing src/app.ts...\r\nRunning vitest...',
      true,
    );
    expect(running.state).toBe('running');
    expect(running.summaryLine).toBe('Running vitest...');
    expect(running.tailLines).toEqual(['Editing src/app.ts...', 'Running vitest...']);

    const attention = summarizeWorkerTerminalOutput(
      'Do you trust the files in this folder?\nYes, proceed (y/n)',
      true,
    );
    expect(attention.state).toBe('needs_attention');

    const idle = summarizeWorkerTerminalOutput('All tests passed.\n❯', true);
    expect(idle.state).toBe('idle');
    expect(idle.summaryLine).toBe('All tests passed.');

    const err = summarizeWorkerTerminalOutput('zsh: command not found: claude', false);
    expect(err.state).toBe('error');

    const exited = summarizeWorkerTerminalOutput('Done.', false);
    expect(exited.state).toBe('exited');
  });

  it('registers env-gated AGY hooks while preserving user hooks and respecting enabled=false', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pulse-agy-hooks-'));
    const hooksPath = join(dir, 'hooks.json');
    try {
      writeFileSync(hooksPath, JSON.stringify({ 'user-custom': { Stop: [{ type: 'command', command: 'echo ok' }] } }));
      expect(ensureAgyWorkerHook(hooksPath)).toBe(true);
      const saved = JSON.parse(readFileSync(hooksPath, 'utf-8'));
      expect(saved['user-custom']).toBeDefined();
      expect(saved['pulse-canvas-worker-hook'].PreInvocation).toHaveLength(1);
      expect(saved['pulse-canvas-worker-hook'].Stop).toHaveLength(1);
      expect(saved['pulse-canvas-worker-hook'].PreToolUse).toHaveLength(1);
      expect(saved['pulse-canvas-worker-hook'].PostToolUse).toHaveLength(1);

      saved['pulse-canvas-worker-hook'] = { enabled: false };
      writeFileSync(hooksPath, JSON.stringify(saved));
      expect(ensureAgyWorkerHook(hooksPath)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('emits tool and reply hook events for AGY and Claude Code and records them cleanly without duplicating prompts', () => {
    const hookDir = mkdtempSync(join(tmpdir(), 'pulse-hook-exec-'));
    try {
      const agyHooks = prepareWorkerPtyHooks('agy', 'w-agy-99', 'worker:w-agy-99', hookDir, true, 'Fix bug');
      expect(agyHooks.agyHookScript).toBeTruthy();
      expect(agyHooks.toolsFile).toBeTruthy();

      const transcriptPath = join(hookDir, 'transcript.jsonl');
      writeFileSync(
        transcriptPath,
        [
          JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Fix bug' }),
          JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Fixed pricing.mjs and tests pass.' }),
        ].join('\n'),
      );

      const runAgy = (payload: Record<string, unknown>) =>
        execFileSync(process.execPath, [agyHooks.agyHookScript!], {
          input: JSON.stringify(payload),
          encoding: 'utf-8',
        });

      expect(runAgy({ hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput: 'Fix bug' })).toBe('{}');
      expect(
        runAgy({
          hookEventName: 'PreToolUse',
          toolCall: { id: 'tc-1', name: 'run_command', args: { CommandLine: 'node --test' } },
        }),
      ).toBe('{}');
      expect(
        runAgy({
          hookEventName: 'PostToolUse',
          toolCall: { id: 'tc-1', name: 'run_command', args: { CommandLine: 'node --test' } },
        }),
      ).toBe('{}');
      expect(
        runAgy({
          hookEventName: 'Stop',
          terminationReason: 'NO_TOOL_CALL',
          lastUserInput: 'Fix bug',
          transcriptPath,
        }),
      ).toBe('{}');

      const toolLines = readFileSync(agyHooks.toolsFile!, 'utf-8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(toolLines).toHaveLength(2);
      expect(toolLines[0].toolEvent).toEqual({
        toolId: 'tc-1',
        phase: 'start',
        toolName: 'run_command',
        detail: 'node --test',
      });
      expect(toolLines[1].toolEvent.phase).toBe('end');

      const stopState = JSON.parse(readFileSync(agyHooks.stateFile, 'utf-8'));
      expect(stopState.state).toBe('idle');
      expect(stopState.reply).toBe('Fixed pricing.mjs and tests pass.');

      // Verify Claude Code registers PreToolUse/PostToolUse in settings and writes tool events
      const ccHooks = prepareWorkerPtyHooks('claude-code', 'w-cc-99', 'worker:w-cc-99', hookDir, true, 'Fix bug');
      const ccSettings = JSON.parse(readFileSync(ccHooks.claudeSettingsFile!, 'utf-8'));
      expect(ccSettings.hooks.PreToolUse).toHaveLength(1);
      expect(ccSettings.hooks.PostToolUse).toHaveLength(1);

      // Verify StructuredWorkerManager applies tool steps and does not duplicate initial prompt
      const mgr = createStructuredWorkerManager();
      mgr.registerTerminalWorker({
        dispatchId: 'w-agy-99',
        ptySessionId: 'worker:w-agy-99',
        agentType: 'agy',
        title: 'AGY test',
        cwd: hookDir,
        interactive: true,
        prompt: 'Fix bug',
      });
      mgr.applyHookEvent(toolLines[0]);
      expect(mgr.getSnapshot('worker:w-agy-99')?.currentTool).toBe('run_command');
      mgr.applyHookEvent(toolLines[1]);
      mgr.applyHookEvent(stopState);

      const snap = mgr.getSnapshot('worker:w-agy-99')!;
      expect(snap.state).toBe('idle');
      expect(snap.currentTool).toBeUndefined();
      expect(snap.finalResult).toBe('Fixed pricing.mjs and tests pass.');
      const toolSteps = (snap.steps ?? []).filter((s) => s.kind === 'tool');
      expect(toolSteps).toHaveLength(1);
      expect(toolSteps[0].toolName).toBe('run_command');
      expect(toolSteps[0].status).toBe('done');
      const userSteps = (snap.steps ?? []).filter((s) => s.speaker === 'user');
      expect(userSteps).toHaveLength(0);
      const assistantSteps = (snap.steps ?? []).filter((s) => s.speaker === 'assistant');
      expect(assistantSteps).toHaveLength(1);
      expect(assistantSteps[0].detail).toBe('Fixed pricing.mjs and tests pass.');
    } finally {
      rmSync(hookDir, { recursive: true, force: true });
    }
  });

  it('folds CR spinner overwrite frames and avoids false needs_attention or idle states', () => {
    const folded = stripAnsiControlChars('⣻\r⣽\r⡿ Eviden\r⢿ Evidence across source files...\nDone');
    expect(folded).toBe('⢿ Evidence across source files...\nDone');

    const autoApproved = summarizeWorkerTerminalOutput(
      'Running tool...\nStatus: auto-approved\nChecking files...',
      true,
    );
    expect(autoApproved.state).toBe('running');

    const persistentFooter = summarizeWorkerTerminalOutput(
      'Analyzing repository files...\n? for shortcuts · shift+tab to cycle · tab to queue',
      true,
    );
    expect(persistentFooter.state).toBe('running');
  });

  it('parses thinking and intermediate text from structured stream and on-disk transcript JSONL', async () => {
    const { parseStructuredWorkerJsonlLine, parseWorkerTranscriptJsonlLine } = await import('./worker-dispatch.js');

    expect(
      parseStructuredWorkerJsonlLine(
        'claude-code',
        JSON.stringify({
          type: 'assistant',
          message: {
            content: [
              { type: 'thinking', thinking: 'Inspecting worker-stream first' },
              { type: 'text', text: 'Let me check worker-stream.ts.' },
            ],
          },
        }),
      ),
    ).toEqual([
      { kind: 'thinking', text: 'Inspecting worker-stream first' },
      { kind: 'text', text: 'Let me check worker-stream.ts.' },
    ]);

    expect(
      parseStructuredWorkerJsonlLine(
        'agy',
        JSON.stringify({
          event: 'step_update',
          step_update: { step_type: 'thought', text_delta: 'Comparing hook events' },
        }),
      ),
    ).toEqual([{ kind: 'thinking', text: 'Comparing hook events' }]);

    expect(
      parseStructuredWorkerJsonlLine(
        'codex',
        JSON.stringify({
          type: 'item.completed',
          item: { type: 'reasoning', summary: [{ text: 'Need to patch context.tsx' }] },
        }),
      ),
    ).toEqual([{ kind: 'thinking', text: 'Need to patch context.tsx' }]);

    expect(
      parseWorkerTranscriptJsonlLine(
        'agy',
        JSON.stringify({ source: 'MODEL', type: 'THOUGHT', content: 'Checking test failure' }),
      ),
    ).toEqual([{ kind: 'thinking', text: 'Checking test failure' }]);

    expect(
      parseWorkerTranscriptJsonlLine(
        'agy',
        JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Running unit tests now.' }),
      ),
    ).toEqual([{ kind: 'text', text: 'Running unit tests now.' }]);
  });
});
