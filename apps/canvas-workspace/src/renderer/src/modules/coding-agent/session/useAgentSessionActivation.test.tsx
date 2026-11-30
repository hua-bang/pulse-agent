// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import type { AgentNodeData } from '../../../types';
import { resolveAutoResumeSession, useAgentSessionActivation } from './useAgentSessionActivation';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('agent session activation', () => {
  it('prepares an eligible team session and emits one resumable launch intent', async () => {
    const onActivate = vi.fn();
    const api = { prepareAgentAutoResume: vi.fn().mockResolvedValue({ ok: true, canResume: true }) };
    const data: AgentNodeData = {
      agentType: 'claude-code', sessionId: 'pty-old', cliSessionId: 'claude-1',
      status: 'done', viewMode: 'restart', cwd: '/repo',
      agentTeamId: 'team-1', agentTeamAgentId: 'agent-1',
    };
    const Harness = () => {
      useAgentSessionActivation({
        data,
        viewMode: 'restart',
        disabled: false,
        teamManaged: true,
        workspaceId: 'workspace-1',
        rootFolder: '/repo',
        api,
        onActivate,
      });
      return null;
    };
    const root = createRoot(document.createElement('div'));
    await act(async () => { root.render(<Harness />); });
    await act(async () => { await Promise.resolve(); });
    expect(api.prepareAgentAutoResume).toHaveBeenCalledWith('workspace-1', 'team-1', 'agent-1');
    expect(onActivate).toHaveBeenCalledWith(expect.objectContaining({
      agentType: 'claude-code', cwd: '/repo', prompt: '', resume: true, mintSession: true,
      nextData: expect.objectContaining({ status: 'running', inlinePrompt: '', promptFile: '' }),
    }));
    await act(async () => { root.unmount(); });
  });

  it('attaches to an already-running remote PTY when another client launches the node', async () => {
    const onActivate = vi.fn();
    const pty = { getCwd: vi.fn().mockResolvedValue({ ok: true, cwd: '/root/project/wayzao' }) };
    const data: AgentNodeData = {
      agentType: 'codex',
      sessionId: 'agent-live-1',
      status: 'running',
      viewMode: 'running',
      cwd: '/root/project/wayzao',
    };
    const Harness = () => {
      useAgentSessionActivation({
        data,
        viewMode: 'setup',
        disabled: false,
        teamManaged: false,
        isRemoteVps: true,
        workspaceId: 'workspace-1',
        rootFolder: '/root/project/wayzao',
        pty,
        onActivate,
      });
      return null;
    };
    const root = createRoot(document.createElement('div'));
    await act(async () => { root.render(<Harness />); });
    await act(async () => { await Promise.resolve(); });
    expect(pty.getCwd).toHaveBeenCalledWith('agent-live-1', 'workspace-1');
    expect(onActivate).toHaveBeenCalledWith({
      agentType: 'codex',
      cwd: '/root/project/wayzao',
      prompt: '',
      resume: false,
      mintSession: false,
      attachOnly: true,
    });
    await act(async () => { root.unmount(); });
  });

  it('preserves a live remote PTY in resolveAutoResumeSession instead of killing and minting', async () => {
    const kill = vi.fn();
    const live = await resolveAutoResumeSession(
      { getCwd: vi.fn().mockResolvedValue({ ok: true, cwd: '/root/wayzao' }), kill },
      'pty-live',
      () => 'pty-fresh',
    );
    expect(live).toEqual({ sessionId: 'pty-live', attachOnly: true });
    expect(kill).not.toHaveBeenCalled();

    const dead = await resolveAutoResumeSession(
      { getCwd: vi.fn().mockResolvedValue({ ok: true, cwd: null }), kill },
      'pty-dead',
      () => 'pty-fresh',
    );
    expect(dead).toEqual({ sessionId: 'pty-fresh', attachOnly: false });
    expect(kill).toHaveBeenCalledWith('pty-dead');
  });
});
