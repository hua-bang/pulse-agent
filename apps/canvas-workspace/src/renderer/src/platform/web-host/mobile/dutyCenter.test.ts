// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createMobileDutyCenter,
  renderMobileTodaySheetHtml,
  renderMobileTodayTriggerHtml,
} from './dutyCenter';

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('mobile Today & Watching sheet (dutyCenter)', () => {
  it('renders Today brief, hides ops jargon, expands watch execution notes, and resolves actions', async () => {
    document.body.innerHTML = `${renderMobileTodayTriggerHtml()}${renderMobileTodaySheetHtml()}`;
    const overlayEl = document.querySelector<HTMLElement>('[data-h5-view="duty"]')!;
    const badgeEl = document.querySelector<HTMLElement>('[data-h5-duty-badge]')!;

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/v1/inbox')) {
        return new Response(
          JSON.stringify({
            ok: true,
            items: [
              {
                id: 'inb-1',
                bucket: 'needs-you',
                source: 'heartbeat',
                sourceLabel: 'Heartbeat · CI',
                workspaceId: 'pulse-agent',
                title: '测试环境登录接口变慢',
                summary: '连续两次响应超过 1.5s',
                createdAt: Date.now(),
                actions: [{ id: 'push', label: '帮我查原因', prompt: 'investigate', primary: true }],
              },
            ],
            quietCountToday: 7,
            quietLogs: [],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/triggers')) {
        return new Response(
          JSON.stringify({
            ok: true,
            triggers: [
              {
                id: 'trg-1',
                kind: 'heartbeat',
                title: '留意登录接口健康度',
                prompt: '仅在响应超过 1.5s 或报错时提醒我',
                workspaceId: 'pulse-agent',
                intervalMinutes: 15,
                enabled: true,
                lastDetail: 'HTTP 200 OK',
                status: 'idle',
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/scheduled/tasks')) {
        return new Response(JSON.stringify({ ok: true, tasks: [] }), { status: 200 });
      }
      if (url.endsWith('/v1/inbox/inb-1/resolve') && init?.method === 'POST') {
        return new Response(JSON.stringify({ ok: true, actionOutcome: '已开始排查' }), {
          status: 200,
        });
      }
      return new Response('{}', { status: 404 });
    });

    const toasts: string[] = [];
    const opened: string[] = [];
    const handle = createMobileDutyCenter({
      overlayEl,
      badgeEl,
      session: {
        endpoint: 'http://127.0.0.1:4310',
        token: 'tok',
        role: 'admin',
        senderName: 'Admin',
        clientId: 'test-client',
      },
      onToast: (m) => toasts.push(m),
      onOpenChat: (target) => opened.push(target.title),
    });

    handle.setVisible(true);
    await handle.refresh();

    expect(badgeEl.hidden).toBe(false);
    expect(badgeEl.textContent).toBe('1');
    expect(overlayEl.textContent).toContain('测试环境登录接口变慢');
    // No raw ops jargon on the Today surface
    expect(overlayEl.textContent).not.toContain('0 Token');
    expect(overlayEl.textContent).not.toContain('Heartbeat');

    // Clicking "继续聊" opens chat and closes the sheet
    overlayEl.querySelector<HTMLButtonElement>('[data-duty-chat="inb-1"]')?.click();
    expect(opened).toEqual(['测试环境登录接口变慢']);
    expect(handle.isOpen()).toBe(false);

    // Reopen and switch to "我在帮你盯着"
    handle.setVisible(true);
    overlayEl.querySelector<HTMLButtonElement>('[data-duty-sub="tasks"]')?.click();
    expect(overlayEl.textContent).toContain('留意登录接口健康度');
    expect(overlayEl.textContent).toContain('每 15 分钟看一眼');
    expect(overlayEl.textContent).not.toContain('HTTP 200 OK');

    // Expand execution note, then reveal technical details
    overlayEl.querySelector<HTMLButtonElement>('[data-duty-expand="trg-1"]')?.click();
    expect(overlayEl.textContent).toContain('Pulse 的执行说明');
    expect(overlayEl.textContent).toContain('仅在响应超过 1.5s 或报错时提醒我');
    overlayEl.querySelector<HTMLButtonElement>('[data-duty-tech="trg-1"]')?.click();
    expect(overlayEl.textContent).toContain('HTTP 200 OK');

    // Switch back and resolve action
    overlayEl.querySelector<HTMLButtonElement>('[data-duty-sub="inbox"]')?.click();
    overlayEl.querySelector<HTMLButtonElement>('[data-duty-resolve="inb-1"]')?.click();
    await vi.waitFor(() => {
      expect(toasts).toContain('已开始排查');
    });
    expect(fetchMock).toHaveBeenCalled();

    handle.destroy();
  });

  it('counts only enabled tasks in the calm empty-state summary', async () => {
    document.body.innerHTML = `${renderMobileTodayTriggerHtml()}${renderMobileTodaySheetHtml()}`;
    const overlayEl = document.querySelector<HTMLElement>('[data-h5-view="duty"]')!;
    const badgeEl = document.querySelector<HTMLElement>('[data-h5-duty-badge]')!;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/v1/inbox')) {
        return new Response(JSON.stringify({ ok: true, items: [] }), { status: 200 });
      }
      if (url.endsWith('/v1/triggers')) {
        return new Response(
          JSON.stringify({
            ok: true,
            triggers: [
              { id: 't1', kind: 'heartbeat', title: 'Enabled', prompt: '', workspaceId: 'ws', intervalMinutes: 15, enabled: true, status: 'idle' },
              { id: 't2', kind: 'heartbeat', title: 'Paused', prompt: '', workspaceId: 'ws', intervalMinutes: 15, enabled: false, status: 'idle' },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/scheduled/tasks')) {
        return new Response(
          JSON.stringify({
            ok: true,
            tasks: [{ id: 's1', title: 'Paused sched', prompt: '', schedule: { kind: 'daily', timeOfDay: '09:00' }, enabled: false, status: 'idle', createdAt: 1, updatedAt: 1 }],
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    });

    const handle = createMobileDutyCenter({
      overlayEl,
      badgeEl,
      session: { endpoint: 'http://127.0.0.1:4310', token: 'tok', role: 'admin', senderName: 'Admin', clientId: 'c1' },
      onToast: () => {},
      onOpenChat: () => {},
    });

    handle.setVisible(true);
    await handle.refresh();
    expect(overlayEl.textContent).toContain('今天一切安静，Pulse 正在帮你盯着 1 件事');
    handle.destroy();
  });
});
