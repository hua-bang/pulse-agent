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
});
