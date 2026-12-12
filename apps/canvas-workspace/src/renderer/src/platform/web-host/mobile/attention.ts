import type { WebHostAuthSession } from '../types';
import type { MobileApi } from './workspaceSwitch';
import { createMobileDutyCenter, type DutyChatTarget, type DutyInboxItem } from './dutyCenter';

const globalStore = '__global_chat__';
type Run = DutyChatTarget & {
  sessionId: string;
  runId: string;
  requestId?: string;
  kind?: 'approval' | 'clarification';
  question?: string;
};

async function loadAttention(session: WebHostAuthSession, ids: string[], signal: AbortSignal) {
  const scopes = new Set([globalStore, ...(session.workspaceId ? [session.workspaceId] : ids)]);
  const pending = [...scopes];
  const runs = new Map<string, Run>();
  while (pending.length) {
    const query = new URLSearchParams({ attention: '1' });
    for (const id of pending.splice(0, 40)) query.append('workspaceId', id);
    const response = await fetch(`${session.endpoint}/v1/agent/runs?${query}`, {
      headers: { Authorization: `Bearer ${session.token}` }, signal, cache: 'no-store',
    });
    if (!response.ok) throw new Error('无法同步会话');
    const data = await response.json() as { ok: boolean; attention?: Run[] };
    if (!data.ok || !Array.isArray(data.attention)) throw new Error('此主机未提供任务状态');
    for (const run of data.attention) {
      if (!scopes.has(run.workspaceId) || !run.sessionId || !run.runId) throw new Error('无效的会话范围');
      runs.set(JSON.stringify([run.workspaceId, run.sessionId]), run);
    }
  }
  return [...runs.values()].sort((left, right) => Number(Boolean(right.requestId)) - Number(Boolean(left.requestId)));
}

export function mountAttention(options: {
  api: MobileApi;
  host: HTMLElement;
  session: WebHostAuthSession;
  workspaces: () => { id: string; name: string }[] | null;
  retryManifest: () => Promise<void>;
  open: (target: DutyChatTarget & { sessionId: string }) => void;
  toast: (message: string) => void;
}) {
  const { host, session, workspaces, toast } = options;
  async function open(target: DutyChatTarget) {
    const workspaceId = target.workspaceId === '__global__' ? globalStore : target.workspaceId;
    if (workspaceId !== globalStore && !workspaces()?.some((item) => item.id === workspaceId)) {
      return toast('当前主机无法打开该工作区');
    }
    const scope = workspaceId === globalStore ? { kind: 'global' as const } : { kind: 'workspace' as const, workspaceId };
    const sessionId = target.sessionId || (await options.api.agent.getCurrentSession({ scope }).catch(() => null))?.sessionId;
    if (!sessionId) return toast('无法打开对话，请刷新');
    if (!disposed) options.open({ ...target, workspaceId, sessionId });
  }
  const overlay = host.querySelector<HTMLElement>('[data-h5-view="duty"]');
  const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-h5-action="open-today"]'));
  const list = document.createElement('section');
  list.className = 'pulse-h5-attention';
  let runs: Run[] | null = null;
  let inbox: DutyInboxItem[] | null = session.role === 'admin' ? null : [];
  let request: AbortController | undefined;
  let timer: number | undefined;
  let disposed = false;

  function render() {
    const actionable = runs?.filter((row) => row.requestId) ?? [];
    const needs = actionable.length + (inbox?.filter((item) => item.bucket === 'needs-you').length ?? 0);
    const unknown = !runs || !inbox;
    const count = needs || runs?.length || 0;
    const label = needs ? '待处理' : runs?.length ? '运行中' : '今日';
    for (const button of buttons) {
      const text = `${label}${count ? ` ${count}` : ''}${unknown ? ' · ?' : ''}`;
      button.textContent = text;
      button.classList.toggle('has-request', needs > 0);
      button.setAttribute('aria-label', `${text}，${unknown ? '部分状态未知，' : ''}查看任务动态`);
    }
    list.replaceChildren();
    const summary = document.createElement('div');
    summary.className = 'pulse-h5-duty-section-title';
    summary.textContent = !runs ? '会话状态未知，请刷新' : runs.length
      ? `当前主机 · 待回复 ${actionable.length} · 运行中 ${runs.length - actionable.length}`
      : '当前主机暂无运行会话';
    list.append(summary);
    for (const run of runs ?? []) {
      const button = document.createElement('button');
      button.type = 'button';
      const scope = run.workspaceId === globalStore ? 'Pulse Agent'
        : workspaces()?.find((entry) => entry.id === run.workspaceId)?.name;
      const state = run.requestId ? run.kind === 'approval' ? '待确认' : '待回复' : '运行中';
      const context = document.createElement('strong');
      context.textContent = `${state} · ${scope} / ${run.title || '会话'}`;
      button.classList.toggle('has-request', Boolean(run.requestId));
      button.append(context, run.question ?? '');
      button.onclick = () => void visit(run);
      list.append(button);
    }
    list.parentElement?.classList.toggle('has-runs', inbox !== null && (Boolean(runs?.length) || !runs));
  }

  const center = createMobileDutyCenter({
    overlayEl: overlay, badgeEl: null, session, onToast: toast, onOpenChat: open,
    onInbox: (items) => { inbox = items; render(); },
    onRenderInbox: (body) => { body.prepend(list); render(); },
  });

  async function refresh() {
    window.clearTimeout(timer);
    request?.abort();
    request = undefined;
    if (!overlay || disposed || document.hidden || window.innerWidth > 768) return;
    const controller = new AbortController();
    request = controller;
    const timeout = window.setTimeout(() => controller.abort(), 8000);
    try {
      const entries = workspaces();
      const next = entries && await loadAttention(session, entries.map((entry) => entry.id), controller.signal);
      if (request === controller) runs = next;
    } catch {
      if (request === controller) runs = null;
    } finally {
      window.clearTimeout(timeout);
      if (!disposed && request === controller) {
        render();
        timer = window.setTimeout(refresh, runs?.length ? 4000 : 10000);
      }
    }
  }

  async function visit(target: Run) {
    const fromSheet = center.isOpen();
    const tab = document.documentElement.dataset.pulseH5Tab;
    const check = refresh();
    const ticket = request;
    await check;
    if (disposed || ticket !== request || document.hidden || window.innerWidth > 768) return;
    if (fromSheet !== center.isOpen() || tab !== document.documentElement.dataset.pulseH5Tab) return;
    const current = runs?.find((row) => row.workspaceId === target.workspaceId && row.sessionId === target.sessionId
      && row.runId === target.runId && row.requestId === target.requestId);
    if (!current) {
      toast(runs ? '任务已更新，请重新选择' : '无法核实任务状态');
      center.setVisible(true);
      return;
    }
    center.setVisible(false);
    open(current);
  }

  for (const button of buttons) {
    button.onclick = () => {
      if (runs?.length === 1 && inbox && !inbox.some((item) => item.bucket === 'needs-you')) {
        void visit(runs[0]);
      } else {
        center.setVisible(true);
        void refresh();
      }
    };
  }
  const resume = () => {
    if (!document.hidden && window.innerWidth <= 768) void center.refresh();
    if (!document.hidden && !workspaces()) void options.retryManifest();
    else void refresh();
  };
  const media = window.matchMedia?.('(max-width: 768px)');
  media?.addEventListener('change', resume);
  document.addEventListener('visibilitychange', resume);
  overlay?.querySelector('[data-h5-action="duty-refresh"]')?.addEventListener('click', () => {
    if (!workspaces()) void options.retryManifest();
    else void refresh();
  });
  render();
  return {
    ...center,
    refresh,
    destroy() {
      disposed = true;
      window.clearTimeout(timer);
      request?.abort();
      document.removeEventListener('visibilitychange', resume);
      media?.removeEventListener('change', resume);
      center.destroy();
    },
  };
}
