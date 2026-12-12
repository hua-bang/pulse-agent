import { describe, expect, it } from 'vitest';
import type { AgentNodeData } from '../../../types';
import {
  buildCodingAgentRestartData,
  getCodingAgentResumeBinding,
  getTeamAutoResumeDecision,
  nextTeamAutoResumeState,
  planCodingAgentLaunchCommand,
  resolveCodingAgentView,
  shouldAutoResumeCodingAgentSession,
} from './sessionLifecycle';

const agent = (patch: Partial<AgentNodeData> = {}): AgentNodeData => ({
  agentType: 'claude-code',
  sessionId: 'pty-1',
  status: 'running',
  viewMode: 'running',
  ...patch,
});

describe('coding-agent session lifecycle', () => {
  it('maps legacy persisted session state to the visible lifecycle view', () => {
    expect(resolveCodingAgentView(agent({ viewMode: undefined, status: 'idle', scrollback: 'prior output' }))).toBe('restart');
    expect(resolveCodingAgentView(agent({ viewMode: undefined, status: 'running', sessionId: '', scrollback: '' }))).toBe('running');
    expect(resolveCodingAgentView(agent({ viewMode: undefined, status: 'idle', sessionId: '', scrollback: '' }))).toBe('setup');
  });

  it('auto-resumes a running node from its session ids alone, without saved output', () => {
    expect(shouldAutoResumeCodingAgentSession(agent({ cliSessionId: 'claude-1', scrollback: undefined }))).toBe(true);
    expect(shouldAutoResumeCodingAgentSession(agent({ agentType: 'agy', cliSessionId: 'agy-1', scrollback: undefined }))).toBe(true);
    expect(shouldAutoResumeCodingAgentSession(agent({ agentType: 'agy', cliSessionId: undefined, scrollback: undefined }))).toBe(false);
    expect(shouldAutoResumeCodingAgentSession(agent({ cliSessionId: undefined, scrollback: undefined }))).toBe(false);
  });

  it('addresses each CLI conversation only through its persisted binding', () => {
    expect(getCodingAgentResumeBinding(agent({ cliSessionId: 'claude-1' })))
      .toEqual({ canResume: true, sessionKey: 'claude-1' });
    expect(getCodingAgentResumeBinding(agent({ agentType: 'agy', cliSessionId: 'agy-1' })))
      .toEqual({ canResume: true, sessionKey: 'agy-1' });
    expect(getCodingAgentResumeBinding(agent({ agentType: 'agy' })))
      .toEqual({ canResume: false, sessionKey: undefined });
    expect(getCodingAgentResumeBinding(agent({ agentType: 'codex', codexSessionId: 'codex-1' })))
      .toEqual({ canResume: true, sessionKey: 'codex-1' });
    expect(getCodingAgentResumeBinding(agent({ agentType: 'pi', piSessionKey: 'pi-1' })))
      .toEqual({ canResume: true, sessionKey: 'pi-1' });
    expect(getCodingAgentResumeBinding(agent({ agentType: 'codex' })))
      .toEqual({ canResume: false, sessionKey: undefined });
  });

  it('builds fresh and resumable commands without falling back to a global latest session', () => {
    expect(planCodingAgentLaunchCommand({
      agentType: 'claude-code', command: 'claude', cliSessionId: 'claude-1',
      resume: false, dangerousMode: true,
    })).toEqual({
      commandLine: "printf '\\033[2J\\033[H'; claude --session-id claude-1 --dangerously-skip-permissions\n",
    });
    expect(planCodingAgentLaunchCommand({
      agentType: 'claude-code', command: 'claude', cliSessionId: 'claude-1', resume: true,
    })).toEqual({
      commandLine: "printf '\\033[2J\\033[H'; claude --resume claude-1\n",
    });
    expect(planCodingAgentLaunchCommand({
      agentType: 'codex', command: 'codex', resume: true,
    })).toEqual({ error: 'missing-codex-session' });
    expect(planCodingAgentLaunchCommand({
      agentType: 'agy', command: 'agy', resume: true,
    })).toEqual({ error: 'missing-agy-session' });
    expect(planCodingAgentLaunchCommand({
      agentType: 'pi', command: 'pi', resume: true,
      piFlags: ' --session-dir "$HOME/.pi/agent/sessions/pulse-canvas/pi-1" --continue',
      teamManaged: true,
    })).toEqual({
      commandLine: "printf '\\033[2J\\033[H'; pi --session-dir \"$HOME/.pi/agent/sessions/pulse-canvas/pi-1\" --continue; exit\n",
    });
    expect(planCodingAgentLaunchCommand({
      agentType: 'agy', command: 'agy', resume: false, dangerousMode: true, prompt: 'fix tests',
    })).toEqual({
      commandLine: "printf '\\033[2J\\033[H'; agy --dangerously-skip-permissions 'fix tests'\n",
    });
    expect(planCodingAgentLaunchCommand({
      agentType: 'agy', command: 'agy', cliSessionId: 'agy-conv-1', resume: true, dangerousMode: true,
    })).toEqual({
      commandLine: "printf '\\033[2J\\033[H'; agy --conversation 'agy-conv-1' --dangerously-skip-permissions\n",
    });
    expect(buildCodingAgentRestartData(
      agent({ agentType: 'agy', cliSessionId: 'agy-conv-1', agySessionToken: 'tok-1' }),
      { agentType: 'agy', cwd: '/repo', savedPrompt: 'hi', sessionId: 'pty-2', shouldResume: true },
    )).toMatchObject({ cliSessionId: 'agy-conv-1', agySessionToken: undefined, inlinePrompt: '' });
    expect(buildCodingAgentRestartData(
      agent({ agentType: 'agy', cliSessionId: 'agy-conv-1', agySessionToken: 'tok-1' }),
      { agentType: 'agy', cwd: '/repo', savedPrompt: 'hi', sessionId: 'pty-2', shouldResume: false },
    )).toMatchObject({ cliSessionId: undefined, agySessionToken: undefined, inlinePrompt: 'hi' });
  });

  it('pins Codex tool commands to this PTY canvas identity, not a shared daemon env', () => {
    const env = ' -c "shell_environment_policy.set.PULSE_CANVAS_WORKSPACE_ID=\\"$PULSE_CANVAS_WORKSPACE_ID\\""'
      + ' -c "shell_environment_policy.set.PULSE_CANVAS_NODE_ID=\\"$PULSE_CANVAS_NODE_ID\\""';
    expect(planCodingAgentLaunchCommand({
      agentType: 'codex', command: 'codex', resume: false, dangerousMode: true,
    })).toEqual({
      commandLine: `printf '\\033[2J\\033[H'; codex${env} --dangerously-bypass-approvals-and-sandbox\n`,
    });
    expect(planCodingAgentLaunchCommand({
      agentType: 'codex', command: 'codex', resume: true, codexSessionId: 'codex-1',
    })).toEqual({
      commandLine: `printf '\\033[2J\\033[H'; codex${env} resume 'codex-1'\n`,
    });
  });

  it('backs off team auto-resume after two attempts and resets after the retry window', () => {
    const data = agent({
      agentTeamId: 'team-1',
      agentTeamAgentId: 'agent-1',
      cliSessionId: 'claude-1',
      agentTeamAutoResume: { sessionKey: 'claude-1', attempts: 2, lastAttemptAt: 1_000 },
    });
    expect(getTeamAutoResumeDecision(data, 5_000)).toEqual({
      eligible: false,
      retryAfterMs: 4_000,
    });
    expect(getTeamAutoResumeDecision(data, 9_000)).toEqual({
      eligible: true,
      retryAfterMs: 0,
    });
    expect(nextTeamAutoResumeState(data, 9_000)).toEqual({
      sessionKey: 'claude-1',
      attempts: 1,
      lastAttemptAt: 9_000,
    });
  });
});
