import type { MobileTab } from '../mobileChatUx';
import type { WebHostAuthSession } from '../types';
import type { MobileApi } from './workspaceSwitch';
import { createMobileDutyCenter, type DutyChatTarget } from './dutyCenter';
import { hideH5Toast } from './chatContinuity';
import type { H5ToastAction } from './h5SafeDelete';
import { h5Copy, isEnglishUi } from './h5Copy';

/** Live state of one conversation, as reported by the host's attention feed. */
export type H5SessionState = 'reply' | 'approval' | 'running';

const globalStore = '__global_chat__';
type Run = DutyChatTarget & {
  sessionId: string;
  runId: string;
  requestId?: string;
  kind?: 'approval' | 'clarification';
  question?: string;
};

function renderTaskInfo(container: HTMLElement, project: string, title: string, summary: string, waiting: boolean) {
  const en = isEnglishUi();
  const name = document.createElement('strong');
  name.textContent = project;
  const subject = document.createElement('span');
  subject.textContent = title || (en ? 'Conversation' : '会话');
  const status = document.createElement('span');
  status.className = 'pulse-h5-task-status';
  status.classList.toggle('has-request', waiting);
  status.textContent = summary;
  container.replaceChildren(name, subject, status);
  container.title = [project, subject.textContent, summary].join(' · ');
}

async function loadAttention(session: WebHostAuthSession, ids: string[], signal: AbortSignal) {
  const en = isEnglishUi();
  const scopes = new Set([globalStore, ...(session.workspaceId ? [session.workspaceId] : ids)]);
  const pending = [...scopes];
  const runs = new Map<string, Run>();
  while (pending.length) {
    const query = new URLSearchParams({ attention: '1' });
    for (const id of pending.splice(0, 40)) query.append('workspaceId', id);
    const response = await fetch(`${session.endpoint}/v1/agent/runs?${query}`, {
      headers: { Authorization: `Bearer ${session.token}` }, signal, cache: 'no-store',
    });
    if (!response.ok) throw new Error(en ? 'Could not sync sessions' : '无法同步会话');
    const data = await response.json() as { ok: boolean; attention?: Run[] };
    if (!data.ok || !Array.isArray(data.attention)) {
      throw new Error(en ? 'Task status not supported on this host' : '此主机未提供任务状态');
    }
    for (const run of data.attention) {
      if (!scopes.has(run.workspaceId) || !run.sessionId || !run.runId) {
        throw new Error(en ? 'Invalid session scope' : '无效的会话范围');
      }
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
  current: () => DutyChatTarget | undefined;
  activeTab: () => MobileTab;
  returnToTab: (tab: MobileTab) => void;
  open: (target: DutyChatTarget & { sessionId: string }) => void;
  toast: (message: string, action?: H5ToastAction) => void;
}) {
  const { host, session, workspaces, toast } = options;
  let navigationId = 0;
  async function open(target: DutyChatTarget) {
    const ticket = ++navigationId;
    const sourceTab = options.activeTab();
    const workspaceId = target.workspaceId === '__global__' ? globalStore : target.workspaceId;
    if (workspaceId !== globalStore && !workspaces()?.some((item) => item.id === workspaceId)) {
      return toast(h5Copy().hostCannotOpen);
    }
    const scope = workspaceId === globalStore ? { kind: 'global' as const } : { kind: 'workspace' as const, workspaceId };
    const sessionId = target.sessionId || (await options.api.agent.getCurrentSession({ scope }).catch(() => null))?.sessionId;
    if (disposed || ticket !== navigationId || sourceTab !== options.activeTab() || window.innerWidth > 768) return;
    if (!sessionId) {
      const copy = h5Copy();
      return toast(copy.openChatFailed, { label: copy.retry, onAction: () => void open(target) });
    }
    if (center.isOpen()) center.setVisible(false);
    options.open({ ...target, workspaceId, sessionId });
  }
  const overlay = host.querySelector<HTMLElement>('[data-h5-view="duty"]');
  const today = host.querySelector<HTMLButtonElement>('[data-h5-today-tab]');
  const badge = today?.querySelector<HTMLElement>('[data-h5-today-badge]');
  const header = host.querySelector<HTMLElement>('[data-h5-chat-topbar]')!;
  const info = document.createElement('div');
  info.className = 'pulse-h5-task-info';
  info.hidden = true;
  header.querySelector('.pulse-h5-pill-group')?.append(info);
  const tabs = host.querySelectorAll<HTMLButtonElement>('[data-h5-tab], [data-h5-today-tab]');
  const next = document.createElement('button');
  next.type = 'button';
  next.dataset.h5Next = '';
  next.hidden = true;
  if (overlay) header.append(next);
  const list = document.createElement('section');
  list.className = 'pulse-h5-attention';
  let runs: Run[] | null = null;
  let inboxKnown = session.role !== 'admin';
  let request: AbortController | undefined;
  let timer: number | undefined;
  let disposed = false;

  const project = (run: DutyChatTarget) => run.workspaceId === globalStore ? 'Pulse Agent'
    : workspaces()?.find(entry => entry.id === run.workspaceId)?.name ?? h5Copy().workspace;
  const stateOf = (run: Run): H5SessionState => run.requestId ? run.kind === 'approval' ? 'approval' : 'reply' : 'running';
  const state = (run: Run) => {
    const copy = h5Copy();
    return { approval: copy.needsApproval, reply: copy.needsReply, running: copy.running }[stateOf(run)];
  };

  function syncSelection(visible: boolean) {
    host.classList.toggle('is-today', visible);
    for (const button of tabs) {
      const selected = visible ? button === today : button.dataset.h5Tab === options.activeTab();
      button.classList.toggle('is-active', selected);
      if (button.getAttribute('role') === 'tab') {
        button.setAttribute('aria-selected', selected ? 'true' : 'false');
      } else if (selected) {
        button.setAttribute('aria-current', 'page');
      } else {
        button.removeAttribute('aria-current');
      }
    }
  }

  function syncActions() {
    syncSelection(center.isOpen());
    const en = isEnglishUi();
    const task = options.current();
    const matches = (run: Run) => run.workspaceId === task?.workspaceId && run.sessionId === task.sessionId;
    const actionable = runs?.filter(row => stateOf(row) !== 'running') ?? [];
    const count = actionable.length;
    const copy = h5Copy();
    if (badge && today) {
      badge.hidden = count === 0;
      badge.textContent = count > 99 ? '99+' : count ? String(count) : '';
      const description = !runs ? copy.statusUnknown
        : count ? `${copy.pending} ${count}` : '';
      today.setAttribute('aria-label', [copy.today, description].filter(Boolean).join(' · '));
    }
    const first = actionable[0];
    const index = actionable.findIndex(matches);
    const another = actionable[index + 1] ?? (index > 0 ? first : undefined);
    const active = runs?.find(matches);
    next.hidden = !task || !another;
    next.classList.toggle('is-ready', !active?.requestId);
    if (task && another) {
      const name = document.createElement('span');
      name.textContent = `${project(another)} · ${another.title}`;
      next.replaceChildren(en ? 'Next ›' : '下一项 ›', name);
      next.setAttribute(
        'aria-label',
        en
          ? `Next, ${state(another)}, ${project(another)}, ${another.title}`
          : `下一项，${state(another)}，${project(another)}，${another.title}`,
      );
      next.onclick = () => void visit(another);
    }
    info.hidden = !task;
    if (task) {
      const summary = active
        ? state(active)
        : !runs
          ? copy.statusUnknown
          : 'runId' in task
            ? en ? 'Updated' : '已更新'
            : en ? 'Activity' : '任务动态';
      renderTaskInfo(info, project(task), task.title, summary, Boolean(active?.requestId));
    }
    return count;
  }

  function render() {
    const waiting = syncActions();
    const en = isEnglishUi();
    list.replaceChildren();
    const summary = document.createElement('div');
    summary.className = 'pulse-h5-duty-section-title';
    summary.textContent = !runs
      ? en ? 'Session status unknown; tap refresh' : '会话状态未知，请刷新'
      : runs.length
        ? en
          ? `Current host · Pending ${waiting} · Running ${runs.length - waiting}`
          : `当前主机 · 待处理 ${waiting} · 运行中 ${runs.length - waiting}`
        : en ? 'No running sessions on current host' : '当前主机暂无运行会话';
    if (!runs || runs.length || session.role !== 'admin') list.append(summary);
    for (const run of runs ?? []) {
      const button = document.createElement('button');
      button.type = 'button';
      const context = document.createElement('strong');
      context.textContent = `${state(run)} · ${project(run)} / ${run.title || (en ? 'Conversation' : '会话')}`;
      const task = options.current();
      if (task?.workspaceId === run.workspaceId && task.sessionId === run.sessionId) {
        button.setAttribute('aria-current', 'true');
        context.prepend(en ? 'Current · ' : '当前 · ');
      }
      button.classList.toggle('has-request', Boolean(run.requestId));
      button.append(context, run.question ?? '');
      button.onclick = () => void visit(run);
      list.append(button);
    }
    list.parentElement?.classList.toggle('has-runs', inboxKnown && (Boolean(runs?.length) || !runs));
  }

  const center = createMobileDutyCenter({
    overlayEl: overlay, session, onToast: toast, onOpenChat: open,
    onVisibilityChange(visible) {
      navigationId++;
      syncSelection(visible);
    },
    onInbox: items => { inboxKnown = items !== null; },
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
    const origin = options.current();
    const fromSheet = center.isOpen();
    const navigation = navigationId;
    const sourceTab = options.activeTab();
    const control = fromSheet || !origin ? list : next;
    control.setAttribute('aria-busy', 'true');
    const check = refresh();
    const ticket = request;
    await check;
    control.removeAttribute('aria-busy');
    if (disposed || !ticket || ticket !== request || document.hidden || window.innerWidth > 768) return;
    if (origin !== options.current() || navigation !== navigationId || sourceTab !== options.activeTab()) return;
    const current = runs?.find((row) => row.workspaceId === target.workspaceId && row.sessionId === target.sessionId
      && row.runId === target.runId && row.requestId === target.requestId);
    if (!current) {
      const en = isEnglishUi();
      toast(
        runs
          ? en ? 'Task updated; please select again' : '任务已更新，请重新选择'
          : en ? 'Could not verify task status' : '无法核实任务状态',
      );
      center.setVisible(true);
      return;
    }
    void open(current);
  }

  function openToday() {
    hideH5Toast();
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && (focused.isContentEditable || focused.matches('input, textarea'))) focused.blur();
    if (!center.isOpen()) center.setVisible(true);
    if (!workspaces()) void options.retryManifest();
    else void refresh();
  }
  if (today) today.onclick = openToday;
  for (const button of tabs) {
    const tab = button.dataset.h5Tab as MobileTab | undefined;
    if (!tab) continue;
    // Returning to the underlying tab must also close Today when the
    // ordinary tab handler skips an already active chat, reader or canvas.
    button.addEventListener('click', () => {
      navigationId++;
      if (center.isOpen()) center.setVisible(false);
      options.returnToTab(tab);
    });
  }
  function onSessionFailed(event: Event) {
    const failed = (event as CustomEvent<DutyChatTarget>).detail;
    const task = options.current();
    if (!task || task.workspaceId !== failed?.workspaceId || task.sessionId !== failed.sessionId) return;
    const copy = h5Copy();
    toast(copy.openChatFailed, {
      label: copy.retry,
      onAction: () => {
        if (!disposed && task === options.current()) void open(task);
      },
    });
  }
  window.addEventListener('pulse-h5-session-failed', onSessionFailed);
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
    openToday,
    refresh,
    syncActions,
    /** Unknown until the first successful attention sync. */
    sessionState(workspaceId: string, sessionId: string): H5SessionState | undefined {
      const run = runs?.find(row => row.workspaceId === workspaceId && row.sessionId === sessionId);
      return run ? stateOf(run) : undefined;
    },
    destroy() {
      disposed = true;
      window.clearTimeout(timer);
      request?.abort();
      document.removeEventListener('visibilitychange', resume);
      media?.removeEventListener('change', resume);
      window.removeEventListener('pulse-h5-session-failed', onSessionFailed);
      center.destroy();
    },
  };
}
