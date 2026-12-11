import type { ScheduledTask } from '../../../../../shared/scheduled';
import type { WebHostAuthSession } from '../types';

export interface DutyInboxAction {
  id: string;
  label: string;
  prompt: string;
  primary?: boolean;
}

export interface DutyInboxItem {
  id: string;
  bucket: 'needs-you' | 'handled';
  source: 'heartbeat' | 'followup' | 'scheduled' | 'webhook';
  sourceLabel: string;
  workspaceId: string;
  sessionId?: string;
  title: string;
  summary: string;
  createdAt: number;
  resolvedNote?: string;
  actions?: DutyInboxAction[];
}

export interface DutyQuietLog {
  at: number;
  triggerId: string;
  title: string;
  detail: string;
}

export interface DutyTrigger {
  id: string;
  kind: 'heartbeat' | 'followup';
  title: string;
  prompt: string;
  workspaceId: string;
  sessionId?: string;
  lastSessionId?: string;
  intervalMinutes: number;
  enabled: boolean;
  lastDetail?: string;
  lastError?: string;
  status: 'idle' | 'running' | 'completed' | 'expired';
}

export interface DutyChatTarget {
  workspaceId: string;
  sessionId?: string;
  title: string;
}

export interface MobileDutyCenterHandle {
  setVisible: (visible: boolean) => void;
  refresh: () => Promise<void>;
  destroy: () => void;
}

export function renderMobileDutyOverlayHtml(drawerIcon: string, chevronIcon: string): string {
  return `<div class="pulse-h5-overlay pulse-h5-duty-overlay" data-h5-view="duty" hidden>
      <div class="pulse-h5-topbar pulse-h5-topbar--floating">
        <button type="button" class="pulse-h5-circle-btn" data-h5-action="open-drawer" aria-label="打开工作区抽屉">${drawerIcon}</button>
        <button type="button" class="pulse-h5-context-pill" data-h5-action="open-drawer">
          <span class="pulse-h5-dot"></span><span>动态</span>${chevronIcon}
        </button>
        <button type="button" class="pulse-h5-circle-btn" data-h5-action="duty-refresh" aria-label="刷新动态">↻</button>
      </div>
      <div class="pulse-h5-duty-scroll" data-h5-duty-body></div>
    </div>`;
}

export function renderMobileDutyTabHtml(): string {
  return `<button type="button" class="pulse-h5-tab" data-h5-tab="duty">
        <span class="pulse-h5-tab-icon-wrap">
          <svg class="pulse-h5-tab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg>
          <span class="pulse-h5-duty-badge" data-h5-duty-badge hidden></span>
        </span>
        <span>动态</span>
      </button>`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatShortTime(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function formatScheduledLabel(task: ScheduledTask): string {
  if (task.schedule.kind === 'daily') return `每天 ${task.schedule.timeOfDay}`;
  if (task.schedule.kind === 'weekly') return `每周 ${task.schedule.timeOfDay}`;
  return `每 ${task.schedule.intervalMinutes} 分钟`;
}

async function fetchDaemonJson<T>(
  session: WebHostAuthSession,
  path: string,
  init?: RequestInit,
): Promise<{ ok: boolean; body: T }> {
  const res = await fetch(`${session.endpoint}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${session.token}`,
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  const body = (await res.json().catch(() => ({}))) as T;
  return { ok: res.ok, body };
}

export function createMobileDutyCenter(options: {
  overlayEl: HTMLElement | null;
  badgeEl: HTMLElement | null;
  session: WebHostAuthSession;
  onToast: (message: string) => void;
  onOpenChat: (target: DutyChatTarget) => void;
}): MobileDutyCenterHandle {
  const { overlayEl, badgeEl, session, onToast, onOpenChat } = options;
  if (!overlayEl || session.role !== 'admin') {
    if (overlayEl) overlayEl.hidden = true;
    return { setVisible: () => {}, refresh: async () => {}, destroy: () => {} };
  }

  const bodyEl = overlayEl.querySelector<HTMLElement>('[data-h5-duty-body]');
  const refreshBtn = overlayEl.querySelector<HTMLButtonElement>('[data-h5-action="duty-refresh"]');

  let activeSub: 'inbox' | 'tasks' = 'inbox';
  let quietExpanded = false;
  let visible = false;
  let destroyed = false;
  let items: DutyInboxItem[] = [];
  let quietCountToday = 0;
  let quietLogs: DutyQuietLog[] = [];
  let triggers: DutyTrigger[] = [];
  let scheduledTasks: ScheduledTask[] = [];
  let loading = false;

  const updateBadge = (): void => {
    if (!badgeEl) return;
    const needs = items.filter((i) => i.bucket === 'needs-you').length;
    badgeEl.textContent = needs > 99 ? '99+' : String(needs);
    badgeEl.hidden = needs <= 0;
  };

  const render = (): void => {
    if (!bodyEl) return;
    const needs = items.filter((i) => i.bucket === 'needs-you');
    const handled = items.filter((i) => i.bucket === 'handled');
    const totalTasks = triggers.length + scheduledTasks.length;

    const quietLogsHtml = quietExpanded
      ? `<div class="pulse-h5-duty-quiet-list">${
          quietLogs.length > 0
            ? quietLogs
                .slice(0, 8)
                .map(
                  (l) =>
                    `<div class="pulse-h5-duty-quiet-row"><span>${formatShortTime(l.at)}</span><span>${escapeHtml(l.title)} · ${escapeHtml(l.detail)}</span></div>`,
                )
                .join('')
            : '<div class="pulse-h5-duty-quiet-row">暂无静默巡检记录</div>'
        }</div>`
      : '';

    const inboxHtml = `
      ${needs.length > 0 ? `<div class="pulse-h5-duty-section-title">待你拍板 (${needs.length})</div>` : ''}
      ${
        needs.length > 0
          ? needs
              .map(
                (item) => `
            <article class="pulse-h5-duty-card">
              <div class="pulse-h5-duty-card-head">
                <span class="pulse-h5-duty-pill is-warn">${escapeHtml(item.sourceLabel)}</span>
                <span class="pulse-h5-duty-meta">${formatShortTime(item.createdAt)}</span>
              </div>
              <div class="pulse-h5-duty-title">${escapeHtml(item.title)}</div>
              <p class="pulse-h5-duty-summary">${escapeHtml(item.summary)}</p>
              <div class="pulse-h5-duty-actions">
                <div class="pulse-h5-duty-btn-row">
                  ${
                    item.actions && item.actions.length > 0
                      ? item.actions
                          .map(
                            (a) =>
                              `<button type="button" class="pulse-h5-duty-btn ${a.primary ? 'is-primary' : ''}" data-duty-resolve="${escapeHtml(item.id)}" data-duty-action="${escapeHtml(a.id)}">${escapeHtml(a.label)}</button>`,
                          )
                          .join('')
                      : `<button type="button" class="pulse-h5-duty-btn is-primary" data-duty-resolve="${escapeHtml(item.id)}">标记已处理</button>`
                  }
                </div>
                <button type="button" class="pulse-h5-duty-link" data-duty-chat="${escapeHtml(item.id)}">展开细聊 →</button>
              </div>
            </article>`,
              )
              .join('')
          : `<div class="pulse-h5-duty-empty">${loading ? '加载中...' : '没有待拍板事项，后台持续低成本值班中'}</div>`
      }
      ${handled.length > 0 ? `<div class="pulse-h5-duty-section-title">已自动处理 (${handled.length})</div>` : ''}
      ${handled
        .slice(0, 20)
        .map(
          (item) => `
          <article class="pulse-h5-duty-card is-handled">
            <div class="pulse-h5-duty-card-head">
              <span class="pulse-h5-duty-pill is-ok">${escapeHtml(item.sourceLabel)}</span>
              <span class="pulse-h5-duty-meta">${formatShortTime(item.createdAt)}</span>
            </div>
            <div class="pulse-h5-duty-title">${escapeHtml(item.title)}</div>
            <div class="pulse-h5-duty-actions">
              <span class="pulse-h5-duty-ok">✓ ${escapeHtml(item.resolvedNote || '已闭环')}</span>
              <button type="button" class="pulse-h5-duty-link" data-duty-chat="${escapeHtml(item.id)}">查看记录</button>
            </div>
          </article>`,
        )
        .join('')}
    `;

    const triggersHtml = triggers
      .map(
        (t) => `
        <div class="pulse-h5-duty-card ${t.enabled ? '' : 'is-disabled'}">
          <div class="pulse-h5-duty-card-head">
            <div class="pulse-h5-duty-row-title">
              <span class="pulse-h5-duty-dot ${t.enabled ? 'is-on' : ''}"></span>
              <span>${escapeHtml(t.title)}</span>
            </div>
            <span class="pulse-h5-duty-pill ${t.kind === 'heartbeat' ? 'is-warn' : 'is-accent'}">${t.kind === 'heartbeat' ? 'Heartbeat' : '自注册回访'}</span>
          </div>
          <p class="pulse-h5-duty-summary">每 ${t.intervalMinutes} 分钟 · ${escapeHtml(t.lastDetail || (t.status === 'completed' ? '已完成' : '等待探测'))}</p>
          <div class="pulse-h5-duty-actions">
            <div class="pulse-h5-duty-btn-row">
              <button type="button" class="pulse-h5-duty-link" data-duty-run-trigger="${escapeHtml(t.id)}">立即探测</button>
              <button type="button" class="pulse-h5-duty-link" data-duty-chat-trigger="${escapeHtml(t.id)}">对话</button>
            </div>
            <button type="button" class="pulse-h5-duty-btn" data-duty-toggle-trigger="${escapeHtml(t.id)}" data-enabled="${t.enabled ? '1' : '0'}">${t.enabled ? '暂停' : '启用'}</button>
          </div>
        </div>`,
      )
      .join('');

    const scheduledHtml = scheduledTasks
      .map(
        (s) => `
        <div class="pulse-h5-duty-card ${s.enabled ? '' : 'is-disabled'}">
          <div class="pulse-h5-duty-card-head">
            <div class="pulse-h5-duty-row-title">
              <span class="pulse-h5-duty-dot ${s.enabled ? 'is-on' : ''}"></span>
              <span>${escapeHtml(s.title)}</span>
            </div>
            <span class="pulse-h5-duty-pill">定时任务</span>
          </div>
          <p class="pulse-h5-duty-summary">${escapeHtml(formatScheduledLabel(s))}${s.lastError ? ` · 失败: ${escapeHtml(s.lastError)}` : ''}</p>
          <div class="pulse-h5-duty-actions">
            <div class="pulse-h5-duty-btn-row">
              <button type="button" class="pulse-h5-duty-link" data-duty-run-sched="${escapeHtml(s.id)}">立即执行</button>
              <button type="button" class="pulse-h5-duty-link" data-duty-chat-sched="${escapeHtml(s.id)}">对话</button>
            </div>
            <button type="button" class="pulse-h5-duty-btn" data-duty-toggle-sched="${escapeHtml(s.id)}" data-enabled="${s.enabled ? '1' : '0'}">${s.enabled ? '暂停' : '启用'}</button>
          </div>
        </div>`,
      )
      .join('');

    const tasksHtml =
      totalTasks > 0
        ? `${triggersHtml}${scheduledHtml}`
        : '<div class="pulse-h5-duty-empty">暂无自动化任务。在对话里说“每 30 分钟帮我盯一下 X”即可自然语言创建。</div>';

    bodyEl.innerHTML = `
      <div class="pulse-h5-duty-seg">
        <button type="button" class="pulse-h5-duty-seg-btn ${activeSub === 'inbox' ? 'is-active' : ''}" data-duty-sub="inbox">收件箱${needs.length ? ` (${needs.length})` : ''}</button>
        <button type="button" class="pulse-h5-duty-seg-btn ${activeSub === 'tasks' ? 'is-active' : ''}" data-duty-sub="tasks">自动化 (${totalTasks})</button>
      </div>
      <button type="button" class="pulse-h5-duty-quiet-bar" data-duty-toggle-quiet>
        <span>今日静默巡检 ${quietCountToday} 次 · 0 Token</span>
        <span class="pulse-h5-duty-link">${quietExpanded ? '收起' : '明细'}</span>
      </button>
      ${quietLogsHtml}
      <div class="pulse-h5-duty-list">${activeSub === 'inbox' ? inboxHtml : tasksHtml}</div>
    `;
  };

  const refresh = async (): Promise<void> => {
    if (destroyed) return;
    loading = true;
    try {
      const [inboxRes, trigRes, schedRes] = await Promise.all([
        fetchDaemonJson<{
          items?: DutyInboxItem[];
          quietCountToday?: number;
          quietLogs?: DutyQuietLog[];
        }>(session, '/v1/inbox').catch(() => null),
        fetchDaemonJson<{ triggers?: DutyTrigger[] }>(session, '/v1/triggers').catch(() => null),
        fetchDaemonJson<{ tasks?: ScheduledTask[] }>(session, '/v1/scheduled/tasks').catch(
          () => null,
        ),
      ]);
      if (destroyed) return;
      if (inboxRes?.ok) {
        items = Array.isArray(inboxRes.body.items) ? inboxRes.body.items : [];
        quietCountToday =
          typeof inboxRes.body.quietCountToday === 'number' ? inboxRes.body.quietCountToday : 0;
        quietLogs = Array.isArray(inboxRes.body.quietLogs) ? inboxRes.body.quietLogs : [];
      }
      if (trigRes?.ok) {
        triggers = Array.isArray(trigRes.body.triggers) ? trigRes.body.triggers : [];
      }
      if (schedRes?.ok) {
        scheduledTasks = Array.isArray(schedRes.body.tasks) ? schedRes.body.tasks : [];
      }
      updateBadge();
    } finally {
      loading = false;
      if (visible) render();
    }
  };

  bodyEl?.addEventListener('click', (event) => {
    const target = event.target as Element | null;
    const subBtn = target?.closest<HTMLButtonElement>('[data-duty-sub]');
    if (subBtn?.dataset.dutySub) {
      activeSub = subBtn.dataset.dutySub === 'tasks' ? 'tasks' : 'inbox';
      render();
      return;
    }
    if (target?.closest('[data-duty-toggle-quiet]')) {
      quietExpanded = !quietExpanded;
      render();
      return;
    }
    const chatBtn = target?.closest<HTMLButtonElement>('[data-duty-chat]');
    if (chatBtn?.dataset.dutyChat) {
      const found = items.find((i) => i.id === chatBtn.dataset.dutyChat);
      if (found)
        onOpenChat({
          workspaceId: found.workspaceId,
          sessionId: found.sessionId,
          title: found.title,
        });
      return;
    }
    const chatTrigBtn = target?.closest<HTMLButtonElement>('[data-duty-chat-trigger]');
    if (chatTrigBtn?.dataset.dutyChatTrigger) {
      const found = triggers.find((t) => t.id === chatTrigBtn.dataset.dutyChatTrigger);
      if (found) {
        onOpenChat({
          workspaceId: found.workspaceId,
          sessionId: found.lastSessionId || found.sessionId,
          title: found.title,
        });
      }
      return;
    }
    const chatSchedBtn = target?.closest<HTMLButtonElement>('[data-duty-chat-sched]');
    if (chatSchedBtn?.dataset.dutyChatSched) {
      const found = scheduledTasks.find((s) => s.id === chatSchedBtn.dataset.dutyChatSched);
      if (found) {
        onOpenChat({
          workspaceId: '__global_chat__',
          sessionId: found.lastSessionId || `sched-${found.id}`,
          title: found.title,
        });
      }
      return;
    }
    const resolveBtn = target?.closest<HTMLButtonElement>('[data-duty-resolve]');
    if (resolveBtn?.dataset.dutyResolve) {
      const id = resolveBtn.dataset.dutyResolve;
      const actionId = resolveBtn.dataset.dutyAction;
      resolveBtn.disabled = true;
      void fetchDaemonJson<{ ok?: boolean; actionOutcome?: string }>(
        session,
        `/v1/inbox/${encodeURIComponent(id)}/resolve`,
        {
          method: 'POST',
          body: JSON.stringify(actionId ? { actionId } : { note: '已在 H5 确认处理' }),
        },
      ).then((res) => {
        onToast(res.ok ? res.body.actionOutcome || '已处理' : '处理失败');
        void refresh();
      });
      return;
    }
    const runTrigBtn = target?.closest<HTMLButtonElement>('[data-duty-run-trigger]');
    if (runTrigBtn?.dataset.dutyRunTrigger) {
      const id = runTrigBtn.dataset.dutyRunTrigger;
      onToast('正在执行探测...');
      void fetchDaemonJson<{ triggered?: boolean; detail?: string }>(
        session,
        `/v1/triggers/${encodeURIComponent(id)}/run`,
        { method: 'POST' },
      ).then((res) => {
        onToast(
          res.ok
            ? res.body.triggered
              ? '命中条件，已唤醒 Agent'
              : `无异常：${res.body.detail || '0 Token 静默'}`
            : '探测失败',
        );
        void refresh();
      });
      return;
    }
    const toggleTrigBtn = target?.closest<HTMLButtonElement>('[data-duty-toggle-trigger]');
    if (toggleTrigBtn?.dataset.dutyToggleTrigger) {
      const id = toggleTrigBtn.dataset.dutyToggleTrigger;
      const nextEnabled = toggleTrigBtn.dataset.enabled !== '1';
      void fetchDaemonJson(session, `/v1/triggers/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: nextEnabled }),
      }).then((res) => {
        onToast(res.ok ? (nextEnabled ? '已启用巡检' : '已暂停巡检') : '更新失败');
        void refresh();
      });
      return;
    }
    const runSchedBtn = target?.closest<HTMLButtonElement>('[data-duty-run-sched]');
    if (runSchedBtn?.dataset.dutyRunSched) {
      const id = runSchedBtn.dataset.dutyRunSched;
      onToast('已触发定时任务');
      void fetchDaemonJson(session, `/v1/scheduled/tasks/${encodeURIComponent(id)}/run`, {
        method: 'POST',
      }).then(() => {
        void refresh();
      });
      return;
    }
    const toggleSchedBtn = target?.closest<HTMLButtonElement>('[data-duty-toggle-sched]');
    if (toggleSchedBtn?.dataset.dutyToggleSched) {
      const id = toggleSchedBtn.dataset.dutyToggleSched;
      const nextEnabled = toggleSchedBtn.dataset.enabled !== '1';
      void fetchDaemonJson(session, `/v1/scheduled/tasks/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: nextEnabled }),
      }).then((res) => {
        onToast(res.ok ? (nextEnabled ? '已启用定时任务' : '已暂停定时任务') : '更新失败');
        void refresh();
      });
    }
  });

  refreshBtn?.addEventListener('click', () => {
    void refresh();
    onToast('已刷新值班状态');
  });

  const pollTimer = window.setInterval(() => {
    if (!document.hidden) void refresh();
  }, 30_000);
  void refresh();

  return {
    setVisible: (next) => {
      visible = next;
      overlayEl.hidden = !next;
      if (next) {
        render();
        void refresh();
      }
    },
    refresh,
    destroy: () => {
      destroyed = true;
      window.clearInterval(pollTimer);
    },
  };
}
