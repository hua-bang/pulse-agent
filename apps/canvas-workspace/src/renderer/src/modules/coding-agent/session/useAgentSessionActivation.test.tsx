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

  it('prefers attachOnly over --resume for a live peer Claude session even when isRemoteVps is still false', async () => {
    const onActivate = vi.fn();
    const pty = { getCwd: vi.fn().mockResolvedValue({ ok: true, cwd: '/Users/colepol/project/Coder' }) };
    const data: AgentNodeData = {
      agentType: 'claude-code',
      sessionId: 'agent-live-claude',
      cliSessionId: '47a73c9c-d7c5-4140-99eb-4fc3e43c1ca2',
      status: 'running',
      viewMode: 'running',
      cwd: '/Users/colepol/project/Coder',
    };
    const Harness = () => {
      useAgentSessionActivation({
        data,
        viewMode: 'setup',
        disabled: false,
        teamManaged: false,
        isRemoteVps: false,
        workspaceId: 'workspace-shared',
        rootFolder: '/Users/colepol/project/Coder',
        pty,
        onActivate,
      });
      return null;
    };
    const root = createRoot(document.createElement('div'));
    await act(async () => { root.render(<Harness />); });
    await act(async () => { await Promise.resolve(); });
    expect(pty.getCwd).toHaveBeenCalledWith('agent-live-claude', 'workspace-shared');
    expect(onActivate).toHaveBeenCalledTimes(1);
    expect(onActivate).toHaveBeenCalledWith({
      agentType: 'claude-code',
      cwd: '/Users/colepol/project/Coder',
      prompt: '',
      resume: false,
      mintSession: false,
      attachOnly: true,
    });
    await act(async () => { root.unmount(); });
  });

  it('falls back to resume with mintSession when a saved session PTY is no longer alive', async () => {
    const onActivate = vi.fn();
    const pty = { getCwd: vi.fn().mockResolvedValue({ ok: false }) };
    const data: AgentNodeData = {
      agentType: 'claude-code',
      sessionId: 'agent-dead-claude',
      cliSessionId: '47a73c9c-d7c5-4140-99eb-4fc3e43c1ca2',
      status: 'running',
      viewMode: 'running',
      cwd: '/Users/colepol/project/Coder',
    };
    const Harness = () => {
      useAgentSessionActivation({
        data,
        viewMode: 'setup',
        disabled: false,
        teamManaged: false,
        workspaceId: 'workspace-shared',
        rootFolder: '/Users/colepol/project/Coder',
        pty,
        onActivate,
      });
      return null;
    };
    const root = createRoot(document.createElement('div'));
    await act(async () => { root.render(<Harness />); });
    await act(async () => { await Promise.resolve(); });
    expect(onActivate).toHaveBeenCalledTimes(1);
    expect(onActivate).toHaveBeenCalledWith({
      agentType: 'claude-code',
      cwd: '/Users/colepol/project/Coder',
      prompt: '',
      resume: true,
      mintSession: true,
    });
    await act(async () => { root.unmount(); });
  });

  it('rebinds with attachOnly when a peer launches a new live sessionId while already in running view', async () => {
    const onActivate = vi.fn();
    const pty = { getCwd: vi.fn().mockResolvedValue({ ok: true, cwd: '/Users/colepol/project/Coder' }) };
    const data: AgentNodeData = {
      agentType: 'claude-code',
      sessionId: 'agent-peer-new',
      cliSessionId: '47a73c9c-d7c5-4140-99eb-4fc3e43c1ca2',
      status: 'running',
      viewMode: 'running',
      cwd: '/Users/colepol/project/Coder',
    };
    const Harness = () => {
      useAgentSessionActivation({
        data,
        viewMode: 'running',
        disabled: false,
        teamManaged: false,
        workspaceId: 'workspace-shared',
        rootFolder: '/Users/colepol/project/Coder',
        pty,
        getActiveSessionId: () => 'agent-old-exited',
        onActivate,
      });
      return null;
    };
    const root = createRoot(document.createElement('div'));
    await act(async () => { root.render(<Harness />); });
    await act(async () => { await Promise.resolve(); });
    expect(pty.getCwd).toHaveBeenCalledWith('agent-peer-new', 'workspace-shared');
    expect(onActivate).toHaveBeenCalledTimes(1);
    expect(onActivate).toHaveBeenCalledWith({
      agentType: 'claude-code',
      cwd: '/Users/colepol/project/Coder',
      prompt: '',
      resume: false,
      mintSession: false,
      attachOnly: true,
      rebind: true,
    });
    await act(async () => { root.unmount(); });
  });
});
