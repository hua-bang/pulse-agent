// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '../../../../../../i18n';
import { ChatToolCalls } from '..';
import type { ToolCallStatus } from '../../../../../../types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  host = null;
  root = null;
});

const renderCalls = (
  tools: ToolCallStatus[],
  opts: { collapsed?: boolean; isStreaming?: boolean } = {},
) => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root?.render(
    <I18nProvider>
      <ChatToolCalls
        tools={tools}
        collapsed={opts.collapsed ?? true}
        isStreaming={opts.isStreaming ?? false}
        expandedTools={new Set<number>()}
        showSectionHeader={false}
        onToggleSection={vi.fn()}
        onToggleToolExpand={vi.fn()}
      />
    </I18nProvider>,
  ));
  return host;
};

describe('DelegationCards in ChatToolCalls', () => {
  it('renders a direct session-jump button even when ChatToolCalls is collapsed', () => {
    const tool: ToolCallStatus = {
      id: 1,
      name: 'delegate_to_workspace',
      status: 'succeeded',
      args: { workspaceId: 'ws-alpha', task: '整理需求清单' },
      result: JSON.stringify({
        ok: true,
        nodeId: 'local',
        workspaceId: 'ws-alpha',
        sessionId: 'sess-worker-1',
        reused: true,
        summary: '已完成整理',
      }),
    };

    const el = renderCalls([tool], { collapsed: true });
    const jumpBtn = el.querySelector<HTMLButtonElement>('[data-action="session-jump"]');
    expect(jumpBtn).not.toBeNull();
    expect(jumpBtn?.dataset.sessionId).toBe('sess-worker-1');
    expect(jumpBtn?.dataset.workspaceId).toBe('ws-alpha');
    expect(el.textContent).toContain('ws-alpha');
    expect(el.textContent).toContain('整理需求清单');
    expect(el.querySelectorAll('.chat-delegation-card__badge')).toHaveLength(1);
  });

  it('shows remote node badge without local session-jump for non-local VPS delegations', () => {
    const tool: ToolCallStatus = {
      id: 2,
      name: 'delegate_to_workspace',
      status: 'succeeded',
      args: { nodeId: 'gpu-box', workspaceId: 'ws-train', task: 'Run eval' },
      result: JSON.stringify({
        ok: true,
        nodeId: 'gpu-box',
        workspaceId: 'ws-train',
        sessionId: 'sess-remote-9',
        reused: false,
      }),
    };

    const el = renderCalls([tool], { collapsed: true });
    expect(el.querySelector('[data-action="session-jump"]')).toBeNull();
    expect(el.textContent).toContain('gpu-box');
    expect(el.textContent).toContain('ws-train');
  });

  it('shows live running status while streaming and error styling when failed', () => {
    const runningTool: ToolCallStatus = {
      id: 3,
      name: 'delegate_to_workspace',
      status: 'running',
      args: { workspaceId: 'ws-beta', task: '检查日志' },
    };
    const streamingEl = renderCalls([runningTool], { collapsed: false, isStreaming: true });
    expect(streamingEl.querySelector('.chat-delegation-card--running')).not.toBeNull();
    expect(streamingEl.querySelector('[data-action="session-jump"]')).toBeNull();
    expect(streamingEl.textContent).toContain('检查日志');

    act(() => root?.unmount());
    host?.remove();

    const failedTool: ToolCallStatus = {
      id: 4,
      name: 'delegate_to_workspace',
      status: 'succeeded',
      args: { workspaceId: 'ws-gamma', task: 'Deploy' },
      result: JSON.stringify({
        ok: false,
        nodeId: 'local',
        workspaceId: 'ws-gamma',
        sessionId: '',
        reused: false,
        error: 'Workspace not found',
      }),
    };
    const failedEl = renderCalls([failedTool], { collapsed: true });
    expect(failedEl.querySelector('.chat-delegation-card--failed')).not.toBeNull();
    expect(failedEl.textContent).toContain('Workspace not found');
  });

  it('recovers session-jump button when tool.result JSON is truncated mid-summary', () => {
    const truncated = '{"ok":true,"nodeId":"local","workspaceId":"ws-1795484119570","sessionId":"vps-worker-99","reused":false,"summary":"Very long markdown summary that gets cut off at 4000 chars';
    const tool: ToolCallStatus = {
      id: 5,
      name: 'delegate_to_workspace',
      status: 'succeeded',
      args: { workspaceId: 'ws-1795484119570', task: 'Pull latest repo' },
      result: truncated,
    };
    const el = renderCalls([tool], { collapsed: true });
    const jumpBtn = el.querySelector<HTMLButtonElement>('[data-action="session-jump"]');
    expect(jumpBtn).not.toBeNull();
    expect(jumpBtn?.dataset.sessionId).toBe('vps-worker-99');
    expect(jumpBtn?.dataset.workspaceId).toBe('ws-1795484119570');
  });

  it('renders a clickable worker_dispatch card with dispatchId and opens terminal on click', async () => {
    const tool: ToolCallStatus = {
      id: 6,
      name: 'worker_dispatch',
      status: 'succeeded',
      args: { agentType: 'claude-code', title: 'Implement worker PTY', prompt: 'do work' },
      result: JSON.stringify({
        ok: true,
        dispatchId: 'w-cc-9a2f10',
        ptySessionId: 'worker:w-cc-9a2f10',
        cliSessionId: 'uuid-1234',
        agentType: 'claude-code',
        title: 'Implement worker PTY',
        cwd: '/repo',
      }),
    };
    const received: unknown[] = [];
    const listener = (event: Event) => received.push((event as CustomEvent).detail);
    window.addEventListener('pulse:open-worker-terminal', listener);

    const el = renderCalls([tool], { collapsed: true });
    const btn = el.querySelector<HTMLButtonElement>('[data-action="worker-terminal-open"]');
    expect(btn).not.toBeNull();
    expect(btn?.dataset.ptySessionId).toBe('worker:w-cc-9a2f10');
    expect(btn?.dataset.workerDispatchId).toBe('w-cc-9a2f10');
    expect(el.textContent).toContain('Claude Code');
    expect(el.textContent).toContain('Implement worker PTY');

    await act(async () => {
      btn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    window.removeEventListener('pulse:open-worker-terminal', listener);

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      dispatchId: 'w-cc-9a2f10',
      ptySessionId: 'worker:w-cc-9a2f10',
      cliSessionId: 'uuid-1234',
      agentType: 'claude-code',
    });
  });

  it('guards AGY takeover until conversation_id is bound, confirms active takeover, and renders semantic timeline drawer', async () => {
    const { encodeStructuredWorkerSnapshot } = await import('@pulse-coder/canvas-agent-tools/worker-dispatch');
    const getScrollback = vi.fn().mockResolvedValue({
      ok: true,
      text: encodeStructuredWorkerSnapshot({
        dispatchId: 'w-agy-1',
        ptySessionId: 'worker:w-agy-1',
        agentType: 'agy',
        title: 'AGY PR review',
        cwd: '/repo',
        mode: 'structured',
        state: 'running',
        startedAt: Date.now() - 3000,
        stepCount: 3,
        resumable: false,
        promptPreview: 'Inspect PR #1429 and #1430 read-only',
        steps: [
          { id: 's1', kind: 'tool', toolName: 'read_file', detail: '/repo/a.ts', status: 'done', durationMs: 300 },
          { id: 's2', kind: 'tool', toolName: 'read_file', detail: '/repo/b.ts', status: 'done', durationMs: 400 },
          { id: 's3', kind: 'tool', toolName: 'run_command', detail: 'gh pr checks 1429', status: 'running' },
        ],
        summaryLine: '▶ run_command: gh pr checks 1429',
        logLines: ['▶ read_file: /repo/a.ts', '▶ read_file: /repo/b.ts', '▶ run_command: gh pr checks 1429'],
      }),
    });
    vi.stubGlobal('canvasWorkspace', { pty: { getScrollback, write: vi.fn(), kill: vi.fn() } });

    try {
      const tool: ToolCallStatus = {
        id: 7,
        name: 'worker_dispatch',
        status: 'succeeded',
        args: { agentType: 'agy', title: 'AGY PR review', prompt: 'Inspect PR #1429 and #1430 read-only' },
        result: JSON.stringify({
          ok: true,
          dispatchId: 'w-agy-1',
          ptySessionId: 'worker:w-agy-1',
          agentType: 'agy',
          title: 'AGY PR review',
          cwd: '/repo',
        }),
      };

      const el = renderCalls([tool], { collapsed: true });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const terminalBtn = el.querySelector<HTMLButtonElement>('[data-action="worker-terminal-open"]');
      expect(terminalBtn?.disabled).toBe(true);

      // Expand semantic timeline drawer
      const header = el.querySelector<HTMLButtonElement>('.chat-worker-card__header');
      await act(async () => {
        header?.click();
      });
      expect(el.textContent).toContain('Read 2 files');
      expect(el.textContent).toContain('gh pr checks 1429');

      // Switch to Prompt tab
      const promptTab = Array.from(el.querySelectorAll<HTMLButtonElement>('.chat-worker-card__tab')).find(
        (b) => b.textContent?.includes('Prompt'),
      );
      await act(async () => {
        promptTab?.click();
      });
      expect(el.textContent).toContain('Inspect PR #1429 and #1430 read-only');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('requires inline confirmation before taking over an active structured worker and supports on-demand resume composer when exited', async () => {
    const { encodeStructuredWorkerSnapshot } = await import('@pulse-coder/canvas-agent-tools/worker-dispatch');
    const write = vi.fn();
    const getScrollback = vi.fn().mockResolvedValue({
      ok: true,
      text: encodeStructuredWorkerSnapshot({
        dispatchId: 'w-agy-2',
        ptySessionId: 'worker:w-agy-2',
        agentType: 'agy',
        title: 'AGY review',
        cwd: '/repo',
        cliSessionId: 'conv-1234567890',
        resumable: true,
        mode: 'structured',
        state: 'running',
        startedAt: Date.now() - 4000,
        stepCount: 1,
        summaryLine: '▶ run_command: git diff',
        logLines: ['▶ run_command: git diff'],
      }),
    });
    vi.stubGlobal('canvasWorkspace', { pty: { getScrollback, write, kill: vi.fn() } });
    const received: unknown[] = [];
    const listener = (event: Event) => received.push((event as CustomEvent).detail);
    window.addEventListener('pulse:open-worker-terminal', listener);

    try {
      const tool: ToolCallStatus = {
        id: 8,
        name: 'worker_dispatch',
        status: 'succeeded',
        args: { agentType: 'agy', title: 'AGY review', prompt: 'Review' },
        result: JSON.stringify({
          ok: true,
          dispatchId: 'w-agy-2',
          ptySessionId: 'worker:w-agy-2',
          agentType: 'agy',
          title: 'AGY review',
          cwd: '/repo',
        }),
      };

      const el = renderCalls([tool], { collapsed: true });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const terminalBtn = el.querySelector<HTMLButtonElement>('[data-action="worker-terminal-open"]');
      expect(terminalBtn?.disabled).toBe(false);

      // First click opens inline takeover confirmation instead of killing stream immediately
      await act(async () => {
        terminalBtn?.click();
      });
      expect(received).toHaveLength(0);
      expect(el.querySelector('.chat-worker-card__takeover-confirm')).not.toBeNull();

      // Confirm button fires terminal takeover with bound cliSessionId
      const confirmBtn = el.querySelector<HTMLButtonElement>('.chat-worker-card__takeover-actions .ui-btn--primary');
      await act(async () => {
        confirmBtn?.click();
        await Promise.resolve();
      });
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        ptySessionId: 'worker:w-agy-2',
        cliSessionId: 'conv-1234567890',
      });
    } finally {
      window.removeEventListener('pulse:open-worker-terminal', listener);
      vi.unstubAllGlobals();
    }
  });

  it('strips shell wrappers in timeline steps and folds leading completed steps when long', async () => {
    const { cleanShellCommand } = await import('../workerCardSteps');
    expect(cleanShellCommand("/bin/zsh -lc 'stty -echo; PYTHON_HISTORY=/dev/null python3 -B -q'"))
      .toBe('python3 -B -q');
    expect(cleanShellCommand('/bin/bash -c "gh pr checks 1429"')).toBe('gh pr checks 1429');

    const { WorkerStepTimeline } = await import('../WorkerStepTimeline');
    const items = [
      { id: '1', tone: 'ok' as const, label: 'Run command', detail: 'step-one' },
      { id: '2', tone: 'ok' as const, label: 'Run command', detail: 'step-two' },
      { id: '3', tone: 'ok' as const, label: 'Run command', detail: 'step-three' },
      { id: '4', tone: 'error' as const, label: 'Run command', detail: 'step-four' },
      { id: '5', tone: 'active' as const, label: 'Run command', detail: 'step-five' },
    ];
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(
        <WorkerStepTimeline id="drawer-test" zh={false} items={items} logText="" />,
      );
    });
    const foldBtn = host.querySelector<HTMLButtonElement>('.chat-worker-timeline__fold');
    expect(foldBtn?.textContent).toContain('2 completed steps');
    expect(host.textContent).not.toContain('step-one');
    expect(host.textContent).toContain('step-five');

    await act(async () => foldBtn?.click());
    expect(host.textContent).toContain('step-one');
    expect(host.textContent).toContain('step-two');
  });
});
