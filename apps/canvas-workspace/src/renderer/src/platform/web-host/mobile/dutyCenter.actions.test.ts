// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { createMobileDutyCenter, renderMobileTodaySheetHtml } from './dutyCenter';

let center: ReturnType<typeof createMobileDutyCenter>;
const button = (key: string) => document.querySelector<HTMLButtonElement>(`[data-duty-${key}]`)!;
const toast = vi.fn();
async function mount(run: () => Promise<Response>, offline = false) {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (init.method) return run();
    if (offline) throw new Error('offline');
    return Response.json({ ok: true, items: [], triggers: [], tasks: [{
      id: 'abc', title: '日报', enabled: true, schedule: { kind: 'daily', timeOfDay: '08:00' },
    }] });
  }));
  document.body.innerHTML = renderMobileTodaySheetHtml();
  center = createMobileDutyCenter({ overlayEl: document.body.firstElementChild as HTMLElement,
    session: { role: 'admin', endpoint: 'https://example.test', token: 'test', clientId: 'c', senderName: 'test' },
    badgeEl: null, onToast: toast, onOpenChat: vi.fn() });
  center.setVisible(true);
  await center.refresh();
  button('sub="tasks"').click();
}
afterEach(() => {
  center.destroy();
  vi.unstubAllGlobals();
  toast.mockClear();
  document.body.replaceChildren();
});

it('locks one task across refresh and confirms execution only after success', async () => {
  let finish!: (value: Response) => void;
  const run = vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; }));
  await mount(run);
  button('run-sched').click();
  await center.refresh();
  expect(button('toggle-sched').disabled).toBe(true);
  button('run-sched').click();
  expect(run).toHaveBeenCalledTimes(1);
  expect(toast).not.toHaveBeenCalled();
  finish(Response.json({ ok: true }));
  await vi.waitFor(() => expect(button('run-sched').disabled).toBe(false));
  expect(toast).toHaveBeenCalledWith('任务执行成功');
});

it('allows retry after a lost response or application failure', async () => {
  const run = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(Response.json({ ok: false }));
  await mount(run);
  button('run-sched').click();
  await vi.waitFor(() => expect(button('run-sched').disabled).toBe(false));
  expect(toast).toHaveBeenCalledWith(expect.stringContaining('未能确认'));
  button('run-sched').click();
  await vi.waitFor(() => expect(toast).toHaveBeenLastCalledWith(expect.stringContaining('失败')));
});

it('distinguishes failed sync from an empty task list', async () => {
  await mount(vi.fn(), true);
  expect(document.body.textContent).toContain('未能同步');
  expect(document.body.textContent).not.toContain('暂无正在跟进');
});
