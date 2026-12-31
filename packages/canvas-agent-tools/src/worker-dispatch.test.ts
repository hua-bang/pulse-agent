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
  parseSafeInteractiveAgentArgs,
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

  it('normalizes Codex structured item.completed tool names and parses Codex rollout function_call/output', async () => {
    const { parseStructuredWorkerJsonlLine, parseWorkerTranscriptJsonlLine } = await import('./worker-dispatch.js');

    expect(
      parseStructuredWorkerJsonlLine(
        'codex',
        JSON.stringify({
          type: 'item.completed',
          item: { type: 'command_execution', status: 'completed', exit_code: 0 },
        }),
      ),
    ).toEqual([{ kind: 'tool_end', toolName: 'Bash', failed: false }]);

    expect(
      parseStructuredWorkerJsonlLine(
        'codex',
        JSON.stringify({
          type: 'item.completed',
          item: { type: 'file_change', status: 'failed' },
        }),
      ),
    ).toEqual([{ kind: 'tool_end', toolName: 'ApplyPatch', failed: true }]);

    expect(
      parseStructuredWorkerJsonlLine(
        'codex',
        JSON.stringify({
          type: 'item.completed',
          item: { type: 'web_search', status: 'completed' },
        }),
      ),
    ).toEqual([{ kind: 'tool_end', toolName: 'web_search', failed: false }]);

    expect(
      parseWorkerTranscriptJsonlLine(
        'codex',
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'function_call',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: 'pnpm test' }),
          },
        }),
      ),
    ).toEqual([{ kind: 'tool_start', toolName: 'Bash', detail: 'pnpm test' }]);

    expect(
      parseWorkerTranscriptJsonlLine(
        'codex',
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'function_call',
            name: 'apply_patch',
            arguments: '*** Begin Patch',
          },
        }),
      ),
    ).toEqual([{ kind: 'tool_start', toolName: 'ApplyPatch' }]);

    expect(
      parseWorkerTranscriptJsonlLine(
        'codex',
        JSON.stringify({
          type: 'response_item',
          payload: { type: 'function_call_output', call_id: 'call-1', output: 'ok' },
        }),
      ),
    ).toEqual([{ kind: 'tool_end' }]);
  });

  it('routes Claude Notification/StopFailure through claude-stop.mjs with ms timestamps and attentionPrompt, and emits AGY cliSessionId for both full and lightweight hooks', () => {
    const hookDir = mkdtempSync(join(tmpdir(), 'pulse-hook-notif-'));
    try {
      const ccHooks = prepareWorkerPtyHooks('claude-code', 'w-cc-notif', 'worker:w-cc-notif', hookDir, true, 'Run check');
      const settings = JSON.parse(readFileSync(ccHooks.claudeSettingsFile!, 'utf-8'));
      expect(settings.hooks.Notification[0].hooks[0].command).toContain('w-cc-notif.claude-stop.mjs');
      expect(settings.hooks.Notification[0].hooks[0].async).toBe(false);
      expect(settings.hooks.StopFailure[0].hooks[0].command).toContain('w-cc-notif.claude-stop.mjs');

      const stopScript = join(hookDir, 'w-cc-notif.claude-stop.mjs');
      execFileSync(process.execPath, [stopScript], {
        input: JSON.stringify({
          hook_event_name: 'UserPromptSubmit',
          session_id: 'cc-s1',
          transcript_path: '/tmp/cc-t1.jsonl',
          prompt: 'Run check',
        }),
      });
      const submitTs = JSON.parse(readFileSync(ccHooks.stateFile, 'utf-8')).ts as number;
      expect(submitTs).toBeGreaterThan(1_700_000_000_000);

      execFileSync(process.execPath, [stopScript], {
        input: JSON.stringify({
          hook_event_name: 'Notification',
          session_id: 'cc-s1',
          message: 'Allow command pnpm test?',
          title: 'Permission required',
        }),
      });
      const notifState = JSON.parse(readFileSync(ccHooks.stateFile, 'utf-8'));
      expect(notifState.state).toBe('needs_attention');
      expect(notifState.attentionPrompt).toBe('Allow command pnpm test?');
      expect(notifState.prompt).toBe('Run check');
      expect(notifState.transcriptPath).toBe('/tmp/cc-t1.jsonl');
      expect(notifState.ts).toBeGreaterThanOrEqual(submitTs);

      execFileSync(process.execPath, [stopScript], {
        input: JSON.stringify({
          hook_event_name: 'StopFailure',
          session_id: 'cc-s1',
          error: 'API overloaded',
        }),
      });
      const failState = JSON.parse(readFileSync(ccHooks.stateFile, 'utf-8'));
      expect(failState.state).toBe('error');
      expect(failState.summaryLine).toBe('API overloaded');
      expect(failState.transcriptPath).toBe('/tmp/cc-t1.jsonl');

      // AGY full hook emits cliSessionId from conversationId
      const agyFull = prepareWorkerPtyHooks('agy', 'w-agy-cid', 'worker:w-agy-cid', hookDir, true);
      execFileSync(process.execPath, [agyFull.agyHookScript!], {
        input: JSON.stringify({
          hookEventName: 'PreInvocation',
          invocationNum: 0,
          conversationId: 'agy-conv-777',
          lastUserInput: 'Fix bug',
        }),
      });
      const agyPre = JSON.parse(readFileSync(agyFull.stateFile, 'utf-8'));
      expect(agyPre.cliSessionId).toBe('agy-conv-777');

      // AGY lightweight (includeReply=false) hook still generates script + env for takeover
      const agyLite = prepareWorkerPtyHooks('agy', 'w-agy-lite', 'worker:w-agy-lite', hookDir, false);
      expect(agyLite.agyHookScript).toBeTruthy();
      expect(agyLite.env?.PULSE_WORKER_AGY_HOOK_SCRIPT).toBe(agyLite.agyHookScript);
      expect(agyLite.toolsFile).toBeUndefined();
      execFileSync(process.execPath, [agyLite.agyHookScript!], {
        input: JSON.stringify({
          hookEventName: 'Stop',
          sessionId: 'agy-sess-888',
          terminationReason: 'NO_TOOL_CALL',
        }),
      });
      const agyLiteState = JSON.parse(readFileSync(agyLite.stateFile, 'utf-8'));
      expect(agyLiteState.state).toBe('idle');
      expect(agyLiteState.cliSessionId).toBe('agy-sess-888');
    } finally {
      rmSync(hookDir, { recursive: true, force: true });
    }
  });

  it('injects codexSessionMarker in prepareInteractiveWorker and finds rollout via pure node:fs findCodexRolloutByMarker', async () => {
    const { mkdirSync, utimesSync } = await import('node:fs');
    const { findCodexRolloutByMarker } = await import('./codex-sessions.js');

    const ids = buildWorkerDispatchIds('codex');
    const launch = prepareInteractiveWorker('codex', ids, 'Audit worker stream', 'ws-1');
    try {
      expect(launch.codexSessionMarker).toBe(ids.codexSessionMarker);
      const markedPrompt = launch.args.at(-1)!;
      expect(markedPrompt).toContain('Audit worker stream');
      expect(markedPrompt).toContain(`<!-- pulse-session:${ids.codexSessionMarker} -->`);
    } finally {
      cleanupWorkerHookFiles(ids.dispatchId);
    }

    const fakeCodexHome = mkdtempSync(join(tmpdir(), 'pulse-codex-home-'));
    try {
      const dayDir = join(fakeCodexHome, 'sessions', '2026', '12', '30');
      mkdirSync(dayDir, { recursive: true });
      const now = Date.now();
      const stalePath = join(dayDir, 'rollout-2026-12-30T01-00-00-11111111-1111-1111-1111-111111111111.jsonl');
      writeFileSync(stalePath, `{"type":"session_meta","payload":{"id":"11111111-1111-1111-1111-111111111111"}}\n{"text":"pulse-worker-match"}\n`);
      const oldSec = (now - 30_000) / 1000;
      utimesSync(stalePath, oldSec, oldSec);

      const livePath = join(dayDir, 'rollout-2026-12-30T12-00-00-22222222-2222-2222-2222-222222222222.jsonl');
      writeFileSync(
        livePath,
        [
          JSON.stringify({ type: 'session_meta', payload: { id: '22222222-2222-2222-2222-222222222222' } }),
          JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text: 'hello <!-- pulse-session:pulse-worker-match -->' }] } }),
        ].join('\n') + '\n',
      );

      expect(findCodexRolloutByMarker('pulse-worker-match', now, fakeCodexHome)).toEqual({
        sessionId: '22222222-2222-2222-2222-222222222222',
        rolloutPath: livePath,
      });
      expect(findCodexRolloutByMarker('nonexistent-marker', now, fakeCodexHome)).toBeNull();
    } finally {
      rmSync(fakeCodexHome, { recursive: true, force: true });
    }
  });

  it('parses safe interactive CLI flags and blocks Pulse-managed flags', () => {
    const claudeOk = parseSafeInteractiveAgentArgs('claude-code', '--model claude-opus-4-6 --effort high');
    expect(claudeOk).toEqual({ ok: true, args: ['--model', 'claude-opus-4-6', '--effort', 'high'] });

    const codexOk = parseSafeInteractiveAgentArgs('codex', '-m gpt-5.4 -c model_reasoning_effort="high"');
    expect(codexOk).toEqual({ ok: true, args: ['-m', 'gpt-5.4', '-c', 'model_reasoning_effort=high'] });

    expect(parseSafeInteractiveAgentArgs('claude-code', '--settings /tmp/x.json').ok).toBe(false);
    expect(parseSafeInteractiveAgentArgs('claude-code', '-p "hello"').ok).toBe(false);
    expect(parseSafeInteractiveAgentArgs('agy', '-i "hello"').ok).toBe(false);
    expect(parseSafeInteractiveAgentArgs('codex', '-c notify=echo').ok).toBe(false);
    expect(parseSafeInteractiveAgentArgs('claude-code', '--model "unterminated').ok).toBe(false);

    const ids = buildWorkerDispatchIds('claude-code');
    const launch = prepareInteractiveWorker('claude-code', ids, 'Check timeline', 'ws-1', undefined, claudeOk.ok ? claudeOk.args : []);
    try {
      const sepIdx = launch.args.indexOf('--');
      expect(sepIdx).toBeGreaterThan(0);
      expect(launch.args.slice(sepIdx - 4, sepIdx)).toEqual(['--model', 'claude-opus-4-6', '--effort', 'high']);
      expect(launch.args[sepIdx + 1]).toBe('Check timeline');
    } finally {
      cleanupWorkerHookFiles(ids.dispatchId);
    }
  });
});
