import type { ScheduledTask } from '../../../../../shared/scheduled';
import type { WebHostAuthSession } from '../types';
import {
  formatScheduledCadence,
  formatTriggerCadence,
  type DutyChatTarget,
  type DutyInboxItem,
  type DutyTrigger,
  type MobileDutyCenterHandle,
} from './dutyCenterTypes';

export {
  formatScheduledCadence,
  formatTriggerCadence,
  type DutyChatTarget,
  type DutyInboxAction,
  type DutyInboxItem,
  type DutyQuietLog,
  type DutyTrigger,
  type MobileDutyCenterHandle,
} from './dutyCenterTypes';

/** Compact topbar trigger button ("今日") for opening the Today & Watching sheet. */
export function renderMobileTodayTriggerHtml(): string {
  return `<button type="button" class="pulse-h5-today-trigger" data-h5-action="open-today" aria-label="打开今日与在跟进">
        <span>今日</span>
        <span class="pulse-h5-duty-badge" data-h5-duty-badge hidden></span>
      </button>`;
}

/** Lightweight slide-up sheet for Today brief + unified background watches (no 4th tab). */
export function renderMobileTodaySheetHtml(): string {
  return `<div class="pulse-h5-today-backdrop" data-h5-view="duty" hidden>
      <div class="pulse-h5-today-sheet" role="dialog" aria-modal="true" aria-label="今日与在跟进">
        <div class="pulse-h5-today-sheet-head">
          <div class="pulse-h5-today-tabs" data-h5-today-tabs>
            <button type="button" class="pulse-h5-duty-seg-btn is-active" data-duty-sub="inbox">今日</button>
            <button type="button" class="pulse-h5-duty-seg-btn" data-duty-sub="tasks">我在帮你盯着</button>
          </div>
          <div class="pulse-h5-today-head-actions">
            <button type="button" class="pulse-h5-duty-link" data-h5-action="duty-refresh" aria-label="刷新">刷新</button>
            <button type="button" class="pulse-h5-duty-link" data-h5-action="close-today" aria-label="关闭">关闭</button>
          </div>
        </div>
        <div class="pulse-h5-duty-scroll" data-h5-duty-body></div>
      </div>
    </div>`;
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
  onInbox?: (items: DutyInboxItem[] | null) => void;
  onRenderInbox?: (body: HTMLElement) => void;
}): MobileDutyCenterHandle {
  const { overlayEl, badgeEl, session, onToast, onOpenChat } = options;
  const admin = session.role === 'admin';
  if (!overlayEl || (!admin && session.role !== 'collaborator')) {
    if (overlayEl) overlayEl.hidden = true;
    return { setVisible: () => {}, isOpen: () => false, refresh: async () => {}, destroy: () => {} };
  }

  const bodyEl = overlayEl.querySelector<HTMLElement>('[data-h5-duty-body]');
  const tabsEl = overlayEl.querySelector<HTMLElement>('[data-h5-today-tabs]');
  const refreshBtn = overlayEl.querySelector<HTMLButtonElement>('[data-h5-action="duty-refresh"]');
  const closeBtn = overlayEl.querySelector<HTMLButtonElement>('[data-h5-action="close-today"]');

  let activeSub: 'inbox' | 'tasks' = 'inbox';
  let visible = false;
  let destroyed = false;
  let items: DutyInboxItem[] = [];
  let triggers: DutyTrigger[] = [];
  let scheduledTasks: ScheduledTask[] = [];
  let loading = false;
  let refreshId = 0;
  let inboxUnknown = false;
  if (!admin) tabsEl?.querySelector('[data-duty-sub="tasks"]')?.remove();
  const expandedIds = new Set<string>();
  const techIds = new Set<string>();

  const setVisible = (next: boolean): void => {
    visible = next;
    overlayEl.hidden = !next;
    overlayEl.classList.toggle('is-open', next);
    if (next) {
      activeSub = 'inbox';
      render();
      void refresh();
    }
  };

  const updateBadge = (): void => {
    if (!badgeEl) return;
    const needs = items.filter((i) => i.bucket === 'needs-you').length;
    badgeEl.textContent = needs > 99 ? '99+' : String(needs);
    badgeEl.hidden = needs <= 0;
  };

  const syncHeaderTabs = (): void => {
    if (!tabsEl) return;
    const needs = items.filter((i) => i.bucket === 'needs-you').length;
    const activeWatches =
      triggers.filter((t) => t.enabled).length + scheduledTasks.filter((s) => s.enabled).length;
    const inboxTab = tabsEl.querySelector<HTMLButtonElement>('[data-duty-sub="inbox"]');
    const tasksTab = tabsEl.querySelector<HTMLButtonElement>('[data-duty-sub="tasks"]');
    if (inboxTab) {
      inboxTab.textContent = needs > 0 ? `今日 (${needs})` : '今日';
      inboxTab.classList.toggle('is-active', activeSub === 'inbox');
    }
    if (tasksTab) {
      tasksTab.textContent = activeWatches > 0 ? `我在帮你盯着 (${activeWatches})` : '我在帮你盯着';
      tasksTab.classList.toggle('is-active', activeSub === 'tasks');
    }
  };

  const render = (): void => {
    syncHeaderTabs();
    if (!bodyEl) return;
    const needs = items.filter((i) => i.bucket === 'needs-you');
    const handled = items.filter((i) => i.bucket === 'handled');
    const totalTasks = triggers.length + scheduledTasks.length;
    const activeWatches =
      triggers.filter((t) => t.enabled).length + scheduledTasks.filter((s) => s.enabled).length;

    const inboxHtml = `
      ${
        needs.length > 0
          ? `<div class="pulse-h5-duty-section-title">需要你拍板 (${needs.length})</div>` +
            needs
              .map(
                (item) => `
            <article class="pulse-h5-duty-card">
              <div class="pulse-h5-duty-card-head">
                <div class="pulse-h5-duty-title">${escapeHtml(item.title)}</div>
                <span class="pulse-h5-duty-meta">${formatShortTime(item.createdAt)}</span>
              </div>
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
                      : `<button type="button" class="pulse-h5-duty-btn is-primary" data-duty-resolve="${escapeHtml(item.id)}">知道了</button>`
                  }
                </div>
                <button type="button" class="pulse-h5-duty-link" data-duty-chat="${escapeHtml(item.id)}">继续聊 →</button>
              </div>
            </article>`,
              )
              .join('')
          : `<div class="pulse-h5-duty-empty">${
              inboxUnknown ? '今日动态暂时无法同步，请刷新' : loading
                ? '加载中...'
                : activeWatches > 0
                  ? `今天一切安静，Pulse 正在帮你盯着 ${activeWatches} 件事`
                  : '今天暂时没有需要拍板的事'
            }</div>`
      }
      ${handled.length > 0 ? `<div class="pulse-h5-duty-section-title">近期已处理 (${handled.length})</div>` : ''}
      ${handled
        .slice(0, 12)
        .map(
          (item) => `
          <article class="pulse-h5-duty-card is-handled">
            <div class="pulse-h5-duty-card-head">
              <div class="pulse-h5-duty-title">${escapeHtml(item.title)}</div>
              <span class="pulse-h5-duty-meta">${formatShortTime(item.createdAt)}</span>
            </div>
            <div class="pulse-h5-duty-actions">
              <span class="pulse-h5-duty-ok">${escapeHtml(item.resolvedNote || '已处理')}</span>
              <button type="button" class="pulse-h5-duty-link" data-duty-chat="${escapeHtml(item.id)}">查看记录</button>
            </div>
          </article>`,
        )
        .join('')}
    `;

    const triggersHtml = triggers
      .map((t) => {
        const isOpen = expandedIds.has(t.id);
        const showTech = techIds.has(t.id);
        return `
        <div class="pulse-h5-duty-card ${t.enabled ? '' : 'is-disabled'}">
          <div class="pulse-h5-duty-card-head">
            <button type="button" class="pulse-h5-duty-expand-btn" data-duty-expand="${escapeHtml(t.id)}">
              <span class="pulse-h5-duty-dot ${t.enabled ? 'is-on' : ''}"></span>
              <span class="pulse-h5-duty-row-title">${escapeHtml(t.title)}</span>
            </button>
            <button type="button" class="pulse-h5-duty-btn" data-duty-toggle-trigger="${escapeHtml(t.id)}" data-enabled="${t.enabled ? '1' : '0'}">${t.enabled ? '暂停' : '恢复'}</button>
          </div>
          <p class="pulse-h5-duty-summary">${escapeHtml(formatTriggerCadence(t))}</p>
          ${
            isOpen
              ? `<div class="pulse-h5-duty-plan">
                  <div class="pulse-h5-duty-plan-label">Pulse 的执行说明</div>
                  <p class="pulse-h5-duty-summary">${escapeHtml(t.prompt || '状态发生变化时在主对话里提醒你。')}</p>
                  <button type="button" class="pulse-h5-duty-link" data-duty-tech="${escapeHtml(t.id)}">${showTech ? '收起技术细节' : '查看技术细节'}</button>
                  ${
                    showTech
                      ? `<div class="pulse-h5-duty-tech">${escapeHtml(
                          `${t.kind === 'heartbeat' ? '周期巡检' : '一次性跟进'} · 间隔 ${t.intervalMinutes} 分钟 · ${t.lastError ? `最近异常: ${t.lastError}` : t.lastDetail || '等待下一次检查'}`,
                        )}</div>`
                      : ''
                  }
                </div>`
              : ''
          }
          <div class="pulse-h5-duty-actions">
            <div class="pulse-h5-duty-btn-row">
              <button type="button" class="pulse-h5-duty-link" data-duty-expand="${escapeHtml(t.id)}">${isOpen ? '收起说明' : '执行说明'}</button>
              <button type="button" class="pulse-h5-duty-link" data-duty-run-trigger="${escapeHtml(t.id)}">立刻看一眼</button>
            </div>
            <button type="button" class="pulse-h5-duty-link" data-duty-chat-trigger="${escapeHtml(t.id)}">继续聊 →</button>
          </div>
        </div>`;
      })
      .join('');

    const scheduledHtml = scheduledTasks
      .map((s) => {
        const isOpen = expandedIds.has(`sched:${s.id}`);
        return `
        <div class="pulse-h5-duty-card ${s.enabled ? '' : 'is-disabled'}">
          <div class="pulse-h5-duty-card-head">
            <button type="button" class="pulse-h5-duty-expand-btn" data-duty-expand="sched:${escapeHtml(s.id)}">
              <span class="pulse-h5-duty-dot ${s.enabled ? 'is-on' : ''}"></span>
              <span class="pulse-h5-duty-row-title">${escapeHtml(s.title)}</span>
            </button>
            <button type="button" class="pulse-h5-duty-btn" data-duty-toggle-sched="${escapeHtml(s.id)}" data-enabled="${s.enabled ? '1' : '0'}">${s.enabled ? '暂停' : '恢复'}</button>
          </div>
          <p class="pulse-h5-duty-summary">定时任务 · ${escapeHtml(formatScheduledCadence(s))}${s.lastError ? ` · 上次未成功` : ''}</p>
          ${
            isOpen
              ? `<div class="pulse-h5-duty-plan">
                  <div class="pulse-h5-duty-plan-label">Pulse 的执行说明</div>
                  <p class="pulse-h5-duty-summary">${escapeHtml(s.prompt || '按设定时间自动运行并整理结果。')}</p>
                </div>`
              : ''
          }
          <div class="pulse-h5-duty-actions">
            <div class="pulse-h5-duty-btn-row">
              <button type="button" class="pulse-h5-duty-link" data-duty-expand="sched:${escapeHtml(s.id)}">${isOpen ? '收起说明' : '执行说明'}</button>
              <button type="button" class="pulse-h5-duty-link" data-duty-run-sched="${escapeHtml(s.id)}">现在跑一次</button>
            </div>
            <button type="button" class="pulse-h5-duty-link" data-duty-chat-sched="${escapeHtml(s.id)}">继续聊 →</button>
          </div>
        </div>`;
      })
      .join('');

    const tasksHtml =
      totalTasks > 0
        ? `<div class="pulse-h5-duty-hint">不用填表单，在对话里直接说“帮我盯着……”就会自动记到这里。</div>${triggersHtml}${scheduledHtml}`
        : '<div class="pulse-h5-duty-empty">暂无正在跟进的事。在对话里直接说“帮我盯着……”即可创建。</div>';

    bodyEl.innerHTML = `<div class="pulse-h5-duty-list">${activeSub === 'inbox' ? inboxHtml : tasksHtml}</div>`;
    if (!admin) bodyEl.replaceChildren();
    if (activeSub === 'inbox') options.onRenderInbox?.(bodyEl);
  };

  const refresh = async (): Promise<void> => {
    if (destroyed || !admin || window.innerWidth > 768 && options.onInbox) return;
    const ticket = ++refreshId;
    loading = true;
    try {
      const [inboxRes, trigRes, schedRes] = await Promise.all([
        fetchDaemonJson<{ items?: DutyInboxItem[] }>(session, '/v1/inbox').catch(() => null),
        fetchDaemonJson<{ triggers?: DutyTrigger[] }>(session, '/v1/triggers').catch(() => null),
        fetchDaemonJson<{ tasks?: ScheduledTask[] }>(session, '/v1/scheduled/tasks').catch(
          () => null,
        ),
      ]);
      if (destroyed || ticket !== refreshId) return;
      inboxUnknown = !inboxRes?.ok || !Array.isArray(inboxRes.body.items);
      items = inboxUnknown ? [] : inboxRes?.body.items ?? [];
      options.onInbox?.(inboxUnknown ? null : items);
      if (trigRes?.ok) {
        triggers = Array.isArray(trigRes.body.triggers) ? trigRes.body.triggers : [];
      }
      if (schedRes?.ok) {
        scheduledTasks = Array.isArray(schedRes.body.tasks) ? schedRes.body.tasks : [];
      }
      updateBadge();
      syncHeaderTabs();
    } finally {
      if (!destroyed && ticket === refreshId) {
        loading = false;
        if (visible) render();
      }
    }
  };

  const openTargetChat = (target: DutyChatTarget): void => {
    setVisible(false);
    onOpenChat(target);
  };

  tabsEl?.addEventListener('click', (event) => {
    const subBtn = (event.target as Element | null)?.closest<HTMLButtonElement>('[data-duty-sub]');
    if (!subBtn?.dataset.dutySub) return;
    activeSub = subBtn.dataset.dutySub === 'tasks' ? 'tasks' : 'inbox';
    render();
  });

  overlayEl.addEventListener('click', (event) => {
    if (event.target === overlayEl) setVisible(false);
  });

  closeBtn?.addEventListener('click', () => setVisible(false));
  refreshBtn?.addEventListener('click', () => {
    void refresh();
  });

  const toggleEnabled = (path: string, nextEnabled: boolean, resumeMsg: string): void => {
    void fetchDaemonJson(session, path, {
      method: 'PATCH',
      body: JSON.stringify({ enabled: nextEnabled }),
    }).then((res) => {
      onToast(res.ok ? (nextEnabled ? resumeMsg : '已暂停') : '更新失败');
      void refresh();
    });
  };

  bodyEl?.addEventListener('click', (event) => {
    const target = event.target as Element | null;
    const expandBtn = target?.closest<HTMLButtonElement>('[data-duty-expand]');
    if (expandBtn?.dataset.dutyExpand) {
      const key = expandBtn.dataset.dutyExpand;
      if (expandedIds.has(key)) expandedIds.delete(key);
      else expandedIds.add(key);
      render();
      return;
    }
    const techBtn = target?.closest<HTMLButtonElement>('[data-duty-tech]');
    if (techBtn?.dataset.dutyTech) {
      const key = techBtn.dataset.dutyTech;
      if (techIds.has(key)) techIds.delete(key);
      else techIds.add(key);
      render();
      return;
    }
    const chatBtn = target?.closest<HTMLButtonElement>('[data-duty-chat]');
    if (chatBtn?.dataset.dutyChat) {
      const found = items.find((i) => i.id === chatBtn.dataset.dutyChat);
      if (found) openTargetChat({ workspaceId: found.workspaceId, sessionId: found.sessionId, title: found.title });
      return;
    }
    const chatTrigBtn = target?.closest<HTMLButtonElement>('[data-duty-chat-trigger]');
    if (chatTrigBtn?.dataset.dutyChatTrigger) {
      const found = triggers.find((t) => t.id === chatTrigBtn.dataset.dutyChatTrigger);
      if (found) openTargetChat({ workspaceId: found.workspaceId, sessionId: found.lastSessionId || found.sessionId, title: found.title });
      return;
    }
    const chatSchedBtn = target?.closest<HTMLButtonElement>('[data-duty-chat-sched]');
    if (chatSchedBtn?.dataset.dutyChatSched) {
      const found = scheduledTasks.find((s) => s.id === chatSchedBtn.dataset.dutyChatSched);
      if (found) openTargetChat({ workspaceId: '__global_chat__', sessionId: found.lastSessionId || `sched-${found.id}`, title: found.title });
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
        { method: 'POST', body: JSON.stringify(actionId ? { actionId } : { note: '已确认' }) },
      ).then((res) => {
        onToast(res.ok ? res.body.actionOutcome || '已处理' : '处理失败');
        void refresh();
      });
      return;
    }
    const runTrigBtn = target?.closest<HTMLButtonElement>('[data-duty-run-trigger]');
    if (runTrigBtn?.dataset.dutyRunTrigger) {
      onToast('正在查看状态...');
      void fetchDaemonJson<{ triggered?: boolean }>(
        session,
        `/v1/triggers/${encodeURIComponent(runTrigBtn.dataset.dutyRunTrigger)}/run`,
        { method: 'POST' },
      ).then((res) => {
        onToast(res.ok ? (res.body.triggered ? '发现变化，已开始处理' : '一切正常，暂无需打扰') : '检查失败');
        void refresh();
      });
      return;
    }
    const toggleTrigBtn = target?.closest<HTMLButtonElement>('[data-duty-toggle-trigger]');
    if (toggleTrigBtn?.dataset.dutyToggleTrigger) {
      toggleEnabled(
        `/v1/triggers/${encodeURIComponent(toggleTrigBtn.dataset.dutyToggleTrigger)}`,
        toggleTrigBtn.dataset.enabled !== '1',
        '已恢复跟进',
      );
      return;
    }
    const runSchedBtn = target?.closest<HTMLButtonElement>('[data-duty-run-sched]');
    if (runSchedBtn?.dataset.dutyRunSched) {
      onToast('已开始运行');
      void fetchDaemonJson(
        session,
        `/v1/scheduled/tasks/${encodeURIComponent(runSchedBtn.dataset.dutyRunSched)}/run`,
        { method: 'POST' },
      ).then(() => void refresh());
      return;
    }
    const toggleSchedBtn = target?.closest<HTMLButtonElement>('[data-duty-toggle-sched]');
    if (toggleSchedBtn?.dataset.dutyToggleSched) {
      toggleEnabled(
        `/v1/scheduled/tasks/${encodeURIComponent(toggleSchedBtn.dataset.dutyToggleSched)}`,
        toggleSchedBtn.dataset.enabled !== '1',
        '已恢复定时任务',
      );
    }
  });

  const pollTimer = window.setInterval(() => {
    if (!document.hidden) void refresh();
  }, 30_000);
  void refresh();

  return {
    setVisible,
    isOpen: () => visible,
    refresh,
    destroy: () => {
      destroyed = true;
      window.clearInterval(pollTimer);
    },
  };
}
