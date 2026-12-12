// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentNodeData, CanvasWorkspaceApi } from '../../../types';

const terminalHarness = vi.hoisted(() => ({ instances: [] as Array<{ input?: (data: string) => void; output: string[] }> }));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit() {}
    proposeDimensions() { return { cols: 80, rows: 24 }; }
  },
}));

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    element: HTMLElement | undefined;
    buffer = { active: { length: 1, baseY: 0, cursorY: 0, getLine: () => ({ translateToString: () => '' }) } };
    options: Record<string, unknown> = {};
    output: string[] = [];
    input?: (data: string) => void;
    constructor() { terminalHarness.instances.push(this); }
    loadAddon() {}
    open(container: HTMLElement) { this.element = document.createElement('div'); container.appendChild(this.element); }
    attachCustomKeyEventHandler() {}
    onData(listener: (data: string) => void) { this.input = listener; return { dispose() {} }; }
    onResize() { return { dispose() {} }; }
    write(value: string) { this.output.push(value); }
    writeln(value = '') { this.output.push(value); }
    refresh() {}
    scrollToBottom() {}
    dispose() {}
  },
}));

import { mountOwnerTerminal, mountReadonlyTerminal } from '..';

describe('owner terminal lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    terminalHarness.instances.length = 0;
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  it('spawns the PTY and writes the node-bound agent command after the shell is ready', async () => {
    let shellData: ((data: string) => void) | undefined;
    let data: AgentNodeData = { agentType: 'claude-code', sessionId: 'pty-1', status: 'running' };
    const pty = {
      spawn: vi.fn().mockResolvedValue({ ok: true, leaseId: 'lease-1' }),
      write: vi.fn(), resize: vi.fn(), kill: vi.fn(),
      getCwd: vi.fn().mockResolvedValue({ ok: true, cwd: '/repo' }),
      checkCommand: vi.fn(),
      onData: vi.fn((_id: string, listener: (value: string) => void) => { shellData = listener; return vi.fn(); }),
      onExit: vi.fn(() => vi.fn()),
    } as unknown as CanvasWorkspaceApi['pty'];
    const mount = mountOwnerTerminal({
      container: document.createElement('div'),
      request: { nodeId: 'node-1', sessionId: 'pty-1', agentType: 'claude-code', cwd: '/repo', resume: false },
      state: {
        get: () => data,
        update: (mutate) => { data = mutate(data); return data; },
      },
      adapters: { pty },
      events: { onLoadingChange: vi.fn(), onExit: vi.fn(), onKeyEvent: () => true },
    });

    await vi.waitFor(() => expect(pty.spawn).toHaveBeenCalledTimes(1));
    shellData?.('$ ');
    await vi.advanceTimersByTimeAsync(100);
    expect(pty.write).toHaveBeenCalledWith(
      'pty-1',
      expect.stringContaining('claude --session-id'),
    );
    expect(data.cliSessionId).toBeTruthy();
    mount.dispose();
  });

  it('shows main\'s live output in read-only mode, falling back to saved output', async () => {
    const live = mountReadonlyTerminal({
      container: document.createElement('div'),
      scrollback: 'stale',
      readLiveOutput: async () => 'live line',
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(terminalHarness.instances.at(-1)?.output.join('\n')).toContain('live line');
    expect(terminalHarness.instances.at(-1)?.output.join('\n')).not.toContain('stale');
    live.dispose();

    const fallback = mountReadonlyTerminal({
      container: document.createElement('div'),
      scrollback: 'saved line',
      readLiveOutput: async () => undefined,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(terminalHarness.instances.at(-1)?.output.join('\n')).toContain('saved line');
    fallback.dispose();
  });

  it('mounts saved output without requiring a PTY bridge in read-only mode', () => {
    const mount = mountReadonlyTerminal({
      container: document.createElement('div'),
      scrollback: 'first line\nsecond line',
    });
    expect(terminalHarness.instances[0].output.join('\n')).toContain('first line\r\nsecond line');
    mount.dispose();
  });

  it('skips re-sending the CLI launch command on reused PTY and does not kill attachOnly sessions on dispose', async () => {
    vi.useFakeTimers();
    let shellData: ((chunk: string) => void) | undefined;
    let data: AgentNodeData = {
      agentType: 'codex',
      cwd: '/root/project/wayzao',
      status: 'running',
      sessionId: 'pty-shared-1',
    };
    const pty = {
      spawn: vi.fn().mockResolvedValue({ ok: true, pid: 42, reused: true }),
      write: vi.fn(),
      resize: vi.fn(),
      kill: vi.fn(),
      getCwd: vi.fn().mockResolvedValue({ ok: true, cwd: '/root/project/wayzao' }),
      publishSnapshot: vi.fn(),
      checkCommand: vi.fn(),
      onData: vi.fn((_id: string, cb: (chunk: string) => void) => { shellData = cb; return () => {}; }),
      onExit: vi.fn(() => () => {}),
    } as unknown as CanvasWorkspaceApi['pty'];

    const mount = mountOwnerTerminal({
      container: document.createElement('div'),
      request: {
        nodeId: 'node-1',
        sessionId: 'pty-shared-1',
        agentType: 'codex',
        cwd: '/root/project/wayzao',
        resume: false,
        attachOnly: true,
      },
      state: {
        get: () => data,
        update: (mutate) => { data = mutate(data); return data; },
      },
      adapters: { pty },
      events: { onLoadingChange: vi.fn(), onExit: vi.fn(), onKeyEvent: () => true },
    });

    await vi.waitFor(() => expect(pty.spawn).toHaveBeenCalledTimes(1));
    shellData?.('Codex TUI running...');
    await vi.advanceTimersByTimeAsync(700);
    expect(pty.write).not.toHaveBeenCalled();

    mount.dispose();
    await Promise.resolve();
    expect(pty.kill).not.toHaveBeenCalled();
  });

  it('captures AGY conversation id via hook token + baseline on fresh launch and resumes via --conversation', async () => {
    let shellData: ((chunk: string) => void) | undefined;
    let data: AgentNodeData = {
      agentType: 'agy',
      sessionId: 'pty-agy-1',
      status: 'running',
      dangerousMode: true,
    };
    const pty = {
      spawn: vi.fn().mockResolvedValue({ ok: true, leaseId: 'lease-agy-1' }),
      write: vi.fn(),
      resize: vi.fn(),
      kill: vi.fn(),
      getCwd: vi.fn().mockResolvedValue({ ok: true, cwd: '/repo' }),
      checkCommand: vi.fn(),
      onData: vi.fn((_id: string, listener: (chunk: string) => void) => { shellData = listener; return vi.fn(); }),
      onExit: vi.fn(() => vi.fn()),
    } as unknown as CanvasWorkspaceApi['pty'];
    const agySessions = {
      prepare: vi.fn().mockResolvedValue({
        ok: true,
        baseline: { sessionIds: ['old-id'] },
        hook: { installed: true },
      }),
      findByToken: vi.fn().mockResolvedValue({
        ok: true,
        session: { id: 'agy-conv-42', source: 'hook' },
      }),
      detectNew: vi.fn().mockResolvedValue({ ok: true }),
    };

    const freshMount = mountOwnerTerminal({
      container: document.createElement('div'),
      request: {
        nodeId: 'node-agy',
        sessionId: 'pty-agy-1',
        agentType: 'agy',
        cwd: '/repo',
        workspaceId: 'ws-1',
        resume: false,
      },
      state: {
        get: () => data,
        update: (mutate) => { data = mutate(data); return data; },
      },
      adapters: { pty, agySessions },
      events: { onLoadingChange: vi.fn(), onExit: vi.fn(), onKeyEvent: () => true },
    });

    await vi.waitFor(() => expect(pty.spawn).toHaveBeenCalledTimes(1));
    const spawnEnv = (pty.spawn as ReturnType<typeof vi.fn>).mock.calls[0][5] as Record<string, string | undefined>;
    expect(spawnEnv.PULSE_CANVAS_AGY_CAPTURE_TOKEN).toMatch(/^agy_[0-9a-f]+$/);
    expect(data.agySessionToken).toBe(spawnEnv.PULSE_CANVAS_AGY_CAPTURE_TOKEN);
    expect(data.cliSessionId).toBeUndefined();

    shellData?.('$ ');
    await vi.advanceTimersByTimeAsync(100);
    await vi.waitFor(() => expect(pty.write).toHaveBeenCalledTimes(1));
    expect(agySessions.prepare).toHaveBeenCalledWith({ cwd: '/repo', workspaceId: 'ws-1' });
    expect(pty.write).toHaveBeenCalledWith(
      'pty-agy-1',
      expect.stringContaining('agy --dangerously-skip-permissions'),
    );

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(data.cliSessionId).toBe('agy-conv-42'));
    expect(data.agySessionToken).toBeUndefined();
    freshMount.dispose();

    // Now resume the same node using its persisted AGY cliSessionId.
    (pty.write as ReturnType<typeof vi.fn>).mockClear();
    (pty.spawn as ReturnType<typeof vi.fn>).mockClear();
    agySessions.prepare.mockClear();

    const resumeMount = mountOwnerTerminal({
      container: document.createElement('div'),
      request: {
        nodeId: 'node-agy',
        sessionId: 'pty-agy-2',
        agentType: 'agy',
        cwd: '/repo',
        workspaceId: 'ws-1',
        resume: true,
      },
      state: {
        get: () => data,
        update: (mutate) => { data = mutate(data); return data; },
      },
      adapters: { pty, agySessions },
      events: { onLoadingChange: vi.fn(), onExit: vi.fn(), onKeyEvent: () => true },
    });

    await vi.waitFor(() => expect(pty.spawn).toHaveBeenCalledTimes(1));
    const resumeEnv = (pty.spawn as ReturnType<typeof vi.fn>).mock.calls[0][5] as Record<string, string | undefined>;
    expect(resumeEnv.PULSE_CANVAS_AGY_CAPTURE_TOKEN).toBeUndefined();
    shellData?.('$ ');
    await vi.advanceTimersByTimeAsync(100);
    await vi.waitFor(() => expect(pty.write).toHaveBeenCalledTimes(1));
    expect(agySessions.prepare).not.toHaveBeenCalled();
    expect(pty.write).toHaveBeenCalledWith(
      'pty-agy-2',
      expect.stringContaining("agy --conversation 'agy-conv-42' --dangerously-skip-permissions"),
    );
    expect(data.cliSessionId).toBe('agy-conv-42');
    resumeMount.dispose();
  });
});
