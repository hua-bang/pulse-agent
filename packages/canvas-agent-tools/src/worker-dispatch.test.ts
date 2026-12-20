import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
import { ensureManagedWorkspaceTrustedForClaude, prepareInteractiveWorker } from './worker-hooks.js';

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
});
