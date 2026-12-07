import { describe, expect, it } from 'vitest';
import {
  buildWorkerDispatchIds,
  buildWorkerMentionPromptGuidance,
  parseWorkerMentions,
  planWorkerLaunchCommand,
  stripAnsiControlChars,
} from './worker-dispatch.js';
import { buildWorkerWakeupMessage, detectWorkerTerminalState } from './worker-lifecycle.js';

describe('worker-dispatch helpers', () => {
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
  });

  it('plans fresh and resume launch commands for claude-code and codex', () => {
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
      '请 @[worker:type:claude-code|Claude Code] 修 bug，同时让 @[worker:session:worker:w-cdx-abc123|codex|补单测] 跑一下测试';
    const mentions = parseWorkerMentions(text);
    expect(mentions).toEqual([
      { kind: 'type', agentType: 'claude-code', label: 'Claude Code' },
      { kind: 'session', ptySessionId: 'worker:w-cdx-abc123', agentType: 'codex', label: '补单测' },
    ]);
    const guidance = buildWorkerMentionPromptGuidance(text);
    expect(guidance).toContain('worker_dispatch');
    expect(guidance).toContain('agentType: "claude-code"');
    expect(guidance).toContain('worker_send');
    expect(guidance).toContain('ptySessionId: "worker:w-cdx-abc123"');
    expect(buildWorkerMentionPromptGuidance('plain message without mentions')).toBeNull();
  });

  it('detects waiting_input, idle, and running terminal states and formats wakeup messages', () => {
    expect(detectWorkerTerminalState('Running tests...\nDo you want to proceed? (y/n)')).toBe(
      'waiting_input',
    );
    expect(detectWorkerTerminalState('All tests passed.\n❯ ')).toBe('idle');
    expect(
      detectWorkerTerminalState('Do you want to proceed? (y/n)\ny\nAll tests passed.\n❯ '),
    ).toBe('idle');
    expect(detectWorkerTerminalState('Compiling TypeScript files...')).toBe('running');

    const msg = buildWorkerWakeupMessage({
      dispatchId: 'w-cc-112233',
      ptySessionId: 'worker:w-cc-112233',
      agentType: 'claude-code',
      title: 'Fix login timeout',
      status: 'waiting_input',
      outputTail: '\x1b[33mAllow once? [y/N]\x1b[0m',
    });
    expect(msg).toContain('[Worker Event]');
    expect(msg).toContain('waiting for user confirmation/input');
    expect(msg).toContain('Allow once? [y/N]');
  });
});
