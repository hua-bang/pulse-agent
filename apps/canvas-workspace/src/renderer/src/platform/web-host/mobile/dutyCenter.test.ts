// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createMobileDutyCenter,
  renderMobileDutyOverlayHtml,
  renderMobileDutyTabHtml,
} from './dutyCenter';

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('mobile dutyCenter', () => {
  it('renders inbox items, updates badge count, and resolves actions via vps-daemon API', async () => {
    document.body.innerHTML = `${renderMobileDutyOverlayHtml('≡', '▾')}${renderMobileDutyTabHtml()}`;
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
                title: 'PR #1425 failed',
                summary: 'Patch ready to push',
                createdAt: Date.now(),
                actions: [{ id: 'push', label: '同意 Push', prompt: 'push fix', primary: true }],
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
                title: 'CI watch',
                prompt: 'check ci',
                workspaceId: 'pulse-agent',
                intervalMinutes: 15,
                enabled: true,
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
        return new Response(JSON.stringify({ ok: true, actionOutcome: '已推送修复' }), {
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
    expect(overlayEl.textContent).toContain('PR #1425 failed');
    expect(overlayEl.textContent).toContain('今日静默巡检 7 次 · 0 Token');

    // Click "展开细聊"
    overlayEl.querySelector<HTMLButtonElement>('[data-duty-chat="inb-1"]')?.click();
    expect(opened).toEqual(['PR #1425 failed']);

    // Switch to Tasks tab
    overlayEl.querySelector<HTMLButtonElement>('[data-duty-sub="tasks"]')?.click();
    expect(overlayEl.textContent).toContain('CI watch');

    // Switch back and click resolve action
    overlayEl.querySelector<HTMLButtonElement>('[data-duty-sub="inbox"]')?.click();
    overlayEl.querySelector<HTMLButtonElement>('[data-duty-resolve="inb-1"]')?.click();
    await vi.waitFor(() => {
      expect(toasts).toContain('已推送修复');
    });
    expect(fetchMock).toHaveBeenCalled();

    handle.destroy();
  });
});
