// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TodayBrief } from './TodayBrief';

let root: Root | null = null;
let host: HTMLDivElement | null = null;

function mount(node: React.ReactElement): HTMLDivElement {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(node);
  });
  return host;
}

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = null;
  host?.remove();
  host = null;
  vi.restoreAllMocks();
});

describe('TodayBrief', () => {
  it('renders nothing when there are no pending items and no active watches', () => {
    const el = mount(<TodayBrief active initialData={{ items: [], triggers: [] }} />);
    expect(el.firstChild).toBeNull();
  });

  it('renders calm single-line summary when watches exist but nothing needs attention', () => {
    const onOpenScheduled = vi.fn();
    const el = mount(
      <TodayBrief
        active
        onOpenScheduled={onOpenScheduled}
        initialData={{
          items: [],
          triggers: [
            {
              id: 't1',
              kind: 'heartbeat',
              title: 'Health watch',
              prompt: 'check',
              workspaceId: 'ws-1',
              intervalMinutes: 15,
              enabled: true,
              status: 'idle',
            },
          ],
        }}
      />,
    );
    const calmBtn = el.querySelector<HTMLButtonElement>('.launcher__today-calm')!;
    expect(calmBtn.textContent).toContain('今天一切安静，Pulse 正在后台帮你盯着 1 件事');
    act(() => {
      calmBtn.click();
    });
    expect(onOpenScheduled).toHaveBeenCalledTimes(1);
  });

  it('renders pending items and opens the owning session or dismisses cleanly', () => {
    const onOpenItemSession = vi.fn();
    const el = mount(
      <TodayBrief
        active
        onOpenItemSession={onOpenItemSession}
        initialData={{
          items: [
            {
              id: 'inb-1',
              bucket: 'needs-you',
              source: 'heartbeat',
              sourceLabel: 'Heartbeat',
              workspaceId: 'ws-1',
              sessionId: 'sess-9',
              title: '登录接口变慢',
              summary: '连续两次响应超过 1.5s',
              createdAt: Date.now(),
            },
          ],
          triggers: [],
        }}
      />,
    );
    expect(el.textContent).toContain('登录接口变慢');
    const buttons = Array.from(el.querySelectorAll('button'));
    const chatBtn = buttons.find((b) => b.textContent?.includes('继续聊'))!;
    act(() => {
      chatBtn.click();
    });
    expect(onOpenItemSession).toHaveBeenCalledWith('ws-1', 'sess-9', '登录接口变慢');

    const okBtn = buttons.find((b) => b.textContent?.includes('知道了'))!;
    act(() => {
      okBtn.click();
    });
    expect(el.textContent).not.toContain('登录接口变慢');
  });

  it('loads enabled local desktop scheduled tasks when no VPS session is stored', async () => {
    window.localStorage.clear();
    const prevApi = (window as { canvasWorkspace?: unknown }).canvasWorkspace;
    (window as { canvasWorkspace?: unknown }).canvasWorkspace = {
      scheduled: {
        list: vi.fn().mockResolvedValue({
          ok: true,
          tasks: [
            { id: 's1', enabled: true },
            { id: 's2', enabled: false },
          ],
        }),
      },
    };
    try {
      const el = mount(<TodayBrief active />);
      await vi.waitFor(() => {
        expect(el.textContent).toContain('今天一切安静，Pulse 正在后台帮你盯着 1 件事');
      });
    } finally {
      (window as { canvasWorkspace?: unknown }).canvasWorkspace = prevApi;
    }
  });
});
