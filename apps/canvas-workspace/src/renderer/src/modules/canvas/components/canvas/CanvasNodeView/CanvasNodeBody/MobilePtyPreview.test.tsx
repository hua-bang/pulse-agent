// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanvasNode } from '../../../../../../types';
import { onOpenWorkerTerminal } from '../../../../../../shared/workerTerminalEvents';
import {
  MobilePtyPreview,
  extractRecentOutputLines,
  resolveMobilePtyDisplayStatus,
  resolveMobilePtyMeta,
  stripTerminalAnsi,
} from './MobilePtyPreview';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeAgentNode(id: string, title: string, data: Record<string, unknown>): CanvasNode {
  return {
    id,
    type: 'agent',
    title,
    x: 0,
    y: 0,
    width: 360,
    height: 260,
    data,
  } as unknown as CanvasNode;
}

describe('MobilePtyPreview', () => {
  let host: HTMLElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    delete (window as unknown as { canvasWorkspace?: unknown }).canvasWorkspace;
    vi.useRealTimers();
  });

  it('strips ANSI sequences and resolves carriage-return overwrites cleanly', () => {
    const raw =
      '\x1b[32m✓\x1b[0m build ok\r\nloading...\rRunning 12/12 tests\n\x1b]0;title\x07done\n';
    expect(stripTerminalAnsi(raw)).toBe('✓ build ok\nRunning 12/12 tests\ndone\n');
    expect(extractRecentOutputLines(raw, 2)).toEqual(['Running 12/12 tests', 'done']);
  });

  it('distinguishes session online/unknown from task execution and prefers real team worker status', () => {
    const agyMeta = resolveMobilePtyMeta(
      makeAgentNode('a-agy', 'Coding Agent', {
        agentType: 'agy',
        status: 'running',
        viewMode: 'running',
        sessionId: 'pty-agy',
      }),
    );
    expect(agyMeta.kindLabel).toBe('Antigravity');

    const runningNode = makeAgentNode('a-run', 'Claude Code', {
      agentType: 'claude-code',
      status: 'running',
      viewMode: 'running',
      sessionId: 'pty-1',
    });
    const meta = resolveMobilePtyMeta(runningNode);

    // Without live probe or real activity signal: never claim working!
    expect(resolveMobilePtyDisplayStatus(meta)).toEqual({ key: 'unknown', label: '状态未知' });
    // With live PTY reachable only: session online, still not claiming task execution!
    expect(resolveMobilePtyDisplayStatus(meta, { liveReachable: true })).toEqual({
      key: 'online',
      label: '会话在线',
    });
    // Real team worker idle overrides data.status === 'running'!
    expect(
      resolveMobilePtyDisplayStatus(meta, { liveReachable: true, teamAgentStatus: 'idle' }),
    ).toEqual({
      key: 'idle',
      label: '空闲',
    });
    // Real team worker working -> confirmed task execution
    expect(
      resolveMobilePtyDisplayStatus(meta, { liveReachable: true, teamAgentStatus: 'working' }),
    ).toEqual({
      key: 'working',
      label: '执行中',
    });

    // Terminal with sessionId is never labeled as actively working
    const termMeta = resolveMobilePtyMeta({
      id: 't1',
      type: 'terminal',
      title: 'Shell',
      x: 0,
      y: 0,
      width: 300,
      height: 200,
      data: { sessionId: 'term-1' },
    } as unknown as CanvasNode);
    expect(resolveMobilePtyDisplayStatus(termMeta)).toEqual({ key: 'unknown', label: '状态未知' });
    expect(resolveMobilePtyDisplayStatus(termMeta, { liveReachable: true })).toEqual({
      key: 'online',
      label: '会话在线',
    });
  });

  it('renders three Coding Agents simultaneously with honest status and real output without xterm', async () => {
    const getScrollback = vi.fn(async (sessionId: string) => {
      if (sessionId === 'pty-claude') {
        return {
          ok: true,
          text: '\x1b[36m[claude]\x1b[0m reading CanvasSurface.tsx\nApplying mobile LOD patch...\nAll 14 assertions passed\n',
        };
      }
      return { ok: false, error: 'not found' };
    });
    const snapshot = vi.fn(async () => ({
      ok: true,
      snapshot: {
        runtime: {
          agents: [{ id: 'worker-1', status: 'idle' }],
        },
      },
    }));
    (window as unknown as { canvasWorkspace?: unknown }).canvasWorkspace = {
      pty: { getScrollback },
      agentTeams: { snapshot },
    };

    const nodes = [
      makeAgentNode('a1', 'Claude Live Session', {
        agentType: 'claude-code',
        status: 'running',
        viewMode: 'running',
        sessionId: 'pty-claude',
        cwd: '/repo/apps/canvas-workspace',
      }),
      makeAgentNode('a2', 'Claude Team Worker Idle', {
        agentType: 'claude-code',
        status: 'running',
        viewMode: 'running',
        sessionId: 'pty-worker',
        agentTeamId: 'team-1',
        agentTeamAgentId: 'worker-1',
        scrollback: 'Ready for next task.\n',
      }),
      makeAgentNode('a3', 'Gemini Lint', {
        agentType: 'gemini-cli',
        status: 'error',
        viewMode: 'restart',
        sessionId: 'pty-gemini',
        scrollback: 'biome lint .\nError: unused import in mobile.ts\n',
      }),
    ];

    await act(async () => {
      root.render(
        <div>
          {nodes.map((node) => (
            <MobilePtyPreview key={node.id} node={node} workspaceId="ws-1" maxLines={3} />
          ))}
        </div>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const cards = Array.from(host.querySelectorAll('.canvas-node-mobile-pty'));
    expect(cards).toHaveLength(3);
    expect(host.querySelectorAll('.xterm')).toHaveLength(0);

    // Live PTY without confirmed task-execution status -> 会话在线 (not 执行中/运行中)
    expect(cards[0].getAttribute('data-mobile-pty-status')).toBe('online');
    expect(cards[0].textContent).toContain('Claude Code');
    expect(cards[0].textContent).toContain('会话在线');
    expect(cards[0].textContent).toContain('All 14 assertions passed');

    // Team worker with data.status='running' but real worker status='idle' -> 空闲
    expect(cards[1].getAttribute('data-mobile-pty-status')).toBe('idle');
    expect(cards[1].textContent).toContain('空闲');
    expect(cards[1].textContent).toContain('Ready for next task.');

    // Error agent shows saved output without unnecessary live polling
    expect(cards[2].getAttribute('data-mobile-pty-status')).toBe('error');
    expect(cards[2].textContent).toContain('出错');
    expect(cards[2].textContent).toContain('Error: unused import in mobile.ts');
  });

  it('retries after transient getScrollback failure with backoff instead of permanently stopping', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const getScrollback = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error('temporary network hiccup');
      return { ok: true, text: 'Recovered live tail\n' };
    });
    (window as unknown as { canvasWorkspace?: unknown }).canvasWorkspace = {
      pty: { getScrollback },
    };

    const node = makeAgentNode('a-retry', 'Retry Agent', {
      agentType: 'claude-code',
      status: 'running',
      viewMode: 'running',
      sessionId: 'pty-retry',
      lastInitPrompt: 'Check mobile zoom layout',
    });

    await act(async () => {
      root.render(<MobilePtyPreview node={node} maxLines={4} />);
      await Promise.resolve();
    });

    // After first transient failure: honest unknown status + empty output (never fabricated)
    expect(
      host.querySelector('.canvas-node-mobile-pty')?.getAttribute('data-mobile-pty-status'),
    ).toBe('unknown');
    expect(host.textContent).toContain('状态未知');
    expect(host.textContent).toContain('任务: Check mobile zoom layout');
    expect(host.textContent).toContain('暂无可用输出');
    expect(getScrollback).toHaveBeenCalledTimes(1);

    // Backoff timer fires and recovers to online + real output!
    await act(async () => {
      vi.advanceTimersByTime(4_100);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getScrollback).toHaveBeenCalledTimes(2);
    expect(
      host.querySelector('.canvas-node-mobile-pty')?.getAttribute('data-mobile-pty-status'),
    ).toBe('online');
    expect(host.textContent).toContain('会话在线');
    expect(host.textContent).toContain('Recovered live tail');
  });

  it('opens full-screen mobile terminal directly when tapping the compact header pill and scales lines to card height', async () => {
    const savedScrollback = Array.from({ length: 24 }, (_, idx) =>
      idx % 3 === 0 ? '⠇' : `line-${idx}`,
    ).join('\n');
    const node = {
      ...makeAgentNode('a-direct', 'Coding Agent', {
        agentType: 'agy',
        status: 'running',
        viewMode: 'running',
        sessionId: 'pty-agy-direct',
        cliSessionId: 'agy-conv-77',
        cwd: '/work/wayzao',
        scrollback: savedScrollback,
      }),
      height: 620,
    };
    const open = vi.fn();
    const dispose = onOpenWorkerTerminal(open);
    try {
      await act(async () => {
        root.render(<MobilePtyPreview node={node} workspaceId="ws-1" />);
        await Promise.resolve();
      });
      const outputText = host.querySelector('.canvas-node-mobile-pty__output')?.textContent ?? '';
      expect(outputText).toContain('line-1');
      expect(outputText).toContain('line-23');
      expect(outputText).not.toMatch(/(?:^|\n)⠇(?:\n|$)/u);

      const metaRow = host.querySelector('.canvas-node-mobile-pty__meta');
      const btn = metaRow?.querySelector<HTMLButtonElement>('.canvas-node-mobile-pty__open-btn');
      expect(btn).toBeTruthy();
      expect(btn?.getAttribute('aria-label')).toBe('打开全屏终端');
      btn!.click();
      expect(open).toHaveBeenCalledTimes(1);
      expect(open).toHaveBeenCalledWith({
        dispatchId: 'a-direct',
        ptySessionId: 'pty-agy-direct',
        agentType: 'agy',
        title: 'Coding Agent',
        cwd: '/work/wayzao',
        cliSessionId: 'agy-conv-77',
        isCanvasAgentNode: true,
        savedScrollback,
        workspaceId: 'ws-1',
        attachMode: 'attach',
      });
    } finally {
      dispose();
    }
  });
});
