import { GLOBAL_CHAT_STORE_ID } from '../../../../../shared/agent-chat';
import type { ScheduledTask } from '../../../../../shared/scheduled';
import type { WebHostAuthSession } from '../types';
import {
  escapeDutyHtml as escapeHtml,
  fetchDutyDaemonJson as fetchDaemonJson,
  formatDutyShortTime as formatShortTime,
  formatScheduledCadence,
  formatTriggerCadence,
  type DutyChatTarget,
  type DutyInboxItem,
  type DutyTrigger,
  type MobileDutyCenterHandle,
} from './dutyCenterTypes';
import { h5Copy } from './h5Copy';
import { acquireH5ModalLock, registerH5EscapeHandler } from './views/modalLock';
import { replaceChildrenFromHtml } from './navigation/domHtml';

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

/** Today and background watches share the floating navigation with the other views. */
export function renderMobileTodaySheetHtml(): string {
  const copy = h5Copy();
  return `<div class="pulse-h5-today-backdrop" data-h5-view="duty" hidden>
      <div class="pulse-h5-today-sheet" role="region" aria-label="${copy.todayAndWatches}">
        <div class="pulse-h5-today-sheet-head">
          <div class="pulse-h5-today-tabs" data-h5-today-tabs>
            <button type="button" class="pulse-h5-duty-seg-btn is-active" data-duty-sub="inbox">${copy.today}</button>
            <button type="button" class="pulse-h5-duty-seg-btn" data-duty-sub="tasks">${copy.watches}</button>
          </div>
          <div class="pulse-h5-today-head-actions">
            <button type="button" class="pulse-h5-duty-link" data-h5-action="duty-refresh" aria-label="${copy.refresh}">${copy.refresh}</button>
            <button type="button" class="pulse-h5-duty-link" data-h5-action="close-today" aria-label="${copy.close}">${copy.close}</button>
          </div>
        </div>
        <div class="pulse-h5-duty-scroll" data-h5-duty-body></div>
      </div>
    </div>`;
}

export function createMobileDutyCenter(options: {
  overlayEl: HTMLElement | null;
  session: WebHostAuthSession;
  onToast: (message: string) => void;
  onOpenChat: (target: DutyChatTarget) => void;
  onVisibilityChange?: (visible: boolean) => void;
  onInbox?: (items: DutyInboxItem[] | null) => void;
  onRenderInbox?: (body: HTMLElement) => void;
}): MobileDutyCenterHandle {
  const { overlayEl, session, onToast, onOpenChat } = options;
  const admin = session.role === 'admin';
  if (!overlayEl || (!admin && session.role !== 'collaborator')) {
    if (overlayEl) overlayEl.hidden = true;
    return { setVisible: () => {}, isOpen: () => false, refresh: async () => {}, destroy: () => {} };
  }

  const bodyEl = overlayEl.querySelector<HTMLElement>('[data-h5-duty-body]');
  const tabsEl = overlayEl.querySelector<HTMLElement>('[data-h5-today-tabs]');
  const refreshBtn = overlayEl.querySelector<HTMLButtonElement>('[data-h5-action="duty-refresh"]');
  const closeBtn = overlayEl.querySelector<HTMLButtonElement>('[data-h5-action="close-today"]');

  let showPaused = false;
  let historyLimit = 5;
  let activeSub: 'inbox' | 'tasks' = 'inbox';
  let visible = false;
  let destroyed = false;
  let items: DutyInboxItem[] = [];
  let triggers: DutyTrigger[] = [];
  let scheduledTasks: ScheduledTask[] = [];
  let loading = false;
  let refreshId = 0;
  let inboxUnknown = false;
  let tasksUnknown = false;
  const pending = new Set<string>();
  if (!admin) tabsEl?.querySelector('[data-duty-sub="tasks"]')?.remove();
  const expandedIds = new Set<string>();
  const techIds = new Set<string>();

  let releaseOverlay: (() => void) | null = null;
  const setVisible = (next: boolean): void => {
    const wasVisible = visible;
    visible = next;
    overlayEl.hidden = !next;
    overlayEl.classList.toggle('is-open', next);
    if (next && !wasVisible) {
      const releaseLock = acquireH5ModalLock();
      const releaseEsc = registerH5EscapeHandler(() => setVisible(false));
      releaseOverlay = () => {
        releaseEsc();
        releaseLock();
      };
    } else if (!next && releaseOverlay) {
      releaseOverlay();
      releaseOverlay = null;
    }
    options.onVisibilityChange?.(next);
    if (next) {
      activeSub = 'inbox';
      if (bodyEl) bodyEl.scrollTop = 0;
      void refresh();
      render();
    }
  };

  const syncHeaderTabs = (): void => {
    const copy = h5Copy();
    if (refreshBtn) {
      refreshBtn.textContent = copy.refresh;
      refreshBtn.setAttribute('aria-label', copy.refresh);
    }
    if (closeBtn) {
      closeBtn.textContent = copy.close;
      closeBtn.setAttribute('aria-label', copy.close);
    }
    if (!tabsEl) return;
    const needs = items.filter((i) => i.bucket === 'needs-you').length;
    const activeWatches =
      triggers.filter((t) => t.enabled).length + scheduledTasks.filter((s) => s.enabled).length;
    const inboxTab = tabsEl.querySelector<HTMLButtonElement>('[data-duty-sub="inbox"]');
    const tasksTab = tabsEl.querySelector<HTMLButtonElement>('[data-duty-sub="tasks"]');
    if (inboxTab) {
      inboxTab.textContent = needs > 0 ? `${copy.today} (${needs})` : copy.today;
      inboxTab.classList.toggle('is-active', activeSub === 'inbox');
    }
    if (tasksTab) {
      tasksTab.textContent = !tasksUnknown && activeWatches > 0 ? `${copy.watches} (${activeWatches})` : copy.watches;
      tasksTab.classList.toggle('is-active', activeSub === 'tasks');
    }
  };

  const render = (): void => {
    const copy = h5Copy();
    syncHeaderTabs();
    if (!bodyEl) return;
    const needs = items.filter((i) => i.bucket === 'needs-you');
    const handled = items.filter((i) => i.bucket === 'handled').sort((a, b) => b.createdAt - a.createdAt);
    const totalTasks = triggers.length + scheduledTasks.length;
    const activeWatches =
      triggers.filter((t) => t.enabled).length + scheduledTasks.filter((s) => s.enabled).length;

    const inboxHtml = `
      ${
        needs.length > 0
          ? `<div class="pulse-h5-duty-section-title">${copy.needsYourCall(needs.length)}</div>` +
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
                      : `<button type="button" class="pulse-h5-duty-btn is-primary" data-duty-resolve="${escapeHtml(item.id)}">${copy.gotIt}</button>`
                  }
                </div>
                <button type="button" class="pulse-h5-duty-link" data-duty-chat="${escapeHtml(item.id)}">${copy.continueChat}</button>
              </div>
            </article>`,
              )
              .join('')
          : `<div class="pulse-h5-duty-empty">${
              inboxUnknown
                ? `${copy.todaySyncFailed} <button type="button" class="pulse-h5-duty-link" data-duty-retry>${copy.retry}</button>`
                : loading
                ? copy.loadingShort
                : !tasksUnknown && activeWatches > 0
                  ? `${copy.noPendingPrefix}<button type="button" data-duty-watches>${copy.watchingCount(activeWatches)}</button>`
                  : copy.noPending
            }</div>`
      }
      ${handled.length > 0 ? `<div class="pulse-h5-duty-section-title">${copy.recentHandled(handled.length)}</div>` : ''}
      ${handled
        .slice(0, historyLimit)
        .map(
          (item) => `
          <button type="button" class="duty-record" data-duty-chat="${escapeHtml(item.id)}">
            <span class="pulse-h5-duty-title">${escapeHtml(item.title)}</span>
            <span class="pulse-h5-duty-meta">${formatShortTime(item.createdAt)}</span>
            <span class="duty-result">${escapeHtml(item.resolvedNote || copy.handled)}</span>
            <span class="duty-view">${copy.viewRecord}</span>
          </button>`,
        )
        .join('')}
      ${handled.length > historyLimit ? `<button type="button" class="duty-more" data-duty-more>${copy.showMoreRecords(handled.length - historyLimit)}</button>` : ''}
    `;

    const triggersHtml = (enabled: boolean) => triggers.filter(t => t.enabled === enabled)
      .map((t) => {
        const isOpen = expandedIds.has(t.id);
        const showTech = techIds.has(t.id);
        return `
        <div class="pulse-h5-duty-card ${t.enabled ? '' : 'is-disabled'}">
          <div class="pulse-h5-duty-card-head">
            <button type="button" class="pulse-h5-duty-expand-btn" aria-expanded="${isOpen}" data-duty-expand="${escapeHtml(t.id)}">
              <span class="pulse-h5-duty-dot ${t.enabled ? 'is-on' : ''}"></span>
              <span class="pulse-h5-duty-row-title">${escapeHtml(t.title)}</span>
            </button>
            <button type="button" class="pulse-h5-duty-btn" data-duty-toggle-trigger="${escapeHtml(t.id)}" data-enabled="${t.enabled ? '1' : '0'}">${t.enabled ? copy.pause : copy.resume}</button>
          </div>
          <p class="pulse-h5-duty-summary">${escapeHtml(formatTriggerCadence(t))}</p>
          ${
            isOpen
              ? `<div class="pulse-h5-duty-plan">
                  <div class="pulse-h5-duty-plan-label">${copy.pulsePlanLabel}</div>
                  <p class="pulse-h5-duty-summary">${escapeHtml(t.prompt || copy.defaultTriggerPrompt)}</p>
                  <button type="button" class="pulse-h5-duty-link" data-duty-tech="${escapeHtml(t.id)}">${showTech ? copy.hideTechDetails : copy.showTechDetails}</button>
                  ${
                    showTech
                      ? `<div class="pulse-h5-duty-tech">${escapeHtml(
                          copy.triggerTechDetail(
                            t.kind === 'heartbeat',
                            t.intervalMinutes,
                            t.lastError ? copy.lastErrorPrefix(t.lastError) : t.lastDetail || copy.waitingNextCheck,
                          ),
                        )}</div>`
                      : ''
                  }
                </div>`
              : ''
          }
          <div class="pulse-h5-duty-actions" ${isOpen ? '' : 'hidden'}>
            <div class="pulse-h5-duty-btn-row">
              <button type="button" class="pulse-h5-duty-link" data-duty-expand="${escapeHtml(t.id)}">${isOpen ? copy.hidePlan : copy.showPlan}</button>
              <button type="button" class="pulse-h5-duty-link" data-duty-run-trigger="${escapeHtml(t.id)}">${copy.checkNow}</button>
            </div>
            <button type="button" class="pulse-h5-duty-link" data-duty-chat-trigger="${escapeHtml(t.id)}">${copy.continueChat}</button>
          </div>
        </div>`;
      })
      .join('');

    const scheduledHtml = (enabled: boolean) => scheduledTasks.filter(s => s.enabled === enabled)
      .map((s) => {
        const isOpen = expandedIds.has(`sched:${s.id}`);
        return `
        <div class="pulse-h5-duty-card ${s.enabled ? '' : 'is-disabled'}">
          <div class="pulse-h5-duty-card-head">
            <button type="button" class="pulse-h5-duty-expand-btn" aria-expanded="${isOpen}" data-duty-expand="sched:${escapeHtml(s.id)}">
              <span class="pulse-h5-duty-dot ${s.enabled ? 'is-on' : ''}"></span>
              <span class="pulse-h5-duty-row-title">${escapeHtml(s.title)}</span>
            </button>
            <button type="button" class="pulse-h5-duty-btn" data-duty-toggle-sched="${escapeHtml(s.id)}" data-enabled="${s.enabled ? '1' : '0'}">${s.enabled ? copy.pause : copy.resume}</button>
          </div>
          <p class="pulse-h5-duty-summary">${copy.scheduledTaskLabel} · ${escapeHtml(formatScheduledCadence(s))}${s.lastError ? ` · ${copy.lastRunFailed}` : ''}</p>
          ${
            isOpen
              ? `<div class="pulse-h5-duty-plan">
                  <div class="pulse-h5-duty-plan-label">${copy.pulsePlanLabel}</div>
                  <p class="pulse-h5-duty-summary">${escapeHtml(s.prompt || copy.defaultScheduledPrompt)}</p>
                </div>`
              : ''
          }
          <div class="pulse-h5-duty-actions" ${isOpen ? '' : 'hidden'}>
            <div class="pulse-h5-duty-btn-row">
              <button type="button" class="pulse-h5-duty-link" data-duty-expand="sched:${escapeHtml(s.id)}">${isOpen ? copy.hidePlan : copy.showPlan}</button>
              <button type="button" class="pulse-h5-duty-link" data-duty-run-sched="${escapeHtml(s.id)}">${copy.runOnce}</button>
            </div>
            <button type="button" class="pulse-h5-duty-link" data-duty-chat-sched="${escapeHtml(s.id)}">${copy.continueChat}</button>
          </div>
        </div>`;
      })
      .join('');

    const paused = totalTasks - activeWatches;
    const tasksHtml = totalTasks > 0
        ? `<div class="pulse-h5-duty-section-title">${copy.watching}${tasksUnknown ? '' : ` · ${activeWatches}`}</div>
           ${triggersHtml(true)}${scheduledHtml(true)}
           ${paused ? `<button type="button" class="duty-more" data-duty-paused aria-expanded="${showPaused}">${copy.pausedCount(paused)}<span>${showPaused ? copy.collapse : copy.expand}</span></button>
           ${showPaused ? triggersHtml(false) + scheduledHtml(false) : ''}` : ''}`
        : tasksUnknown ? '' : loading ? `<div class="pulse-h5-duty-empty">${copy.loadingWatches}</div>`
        : `<div class="pulse-h5-duty-empty">${copy.noWatchesHint}</div>`;

    const warning = tasksUnknown
      ? `<div class="pulse-h5-duty-hint" role="status">${copy.partialWatchesFailed} <button type="button" class="pulse-h5-duty-link" data-duty-retry>${copy.retry}</button></div>`
      : '';
    replaceChildrenFromHtml(
      bodyEl,
      `<div class="pulse-h5-duty-list">${activeSub === 'inbox' ? inboxHtml : warning + tasksHtml}</div>`,
    );
    syncPending();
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
      tasksUnknown = !trigRes?.ok || !Array.isArray(trigRes.body.triggers)
        || !schedRes?.ok || !Array.isArray(schedRes.body.tasks);
      triggers = trigRes?.ok && Array.isArray(trigRes.body.triggers) ? trigRes.body.triggers : [];
      scheduledTasks = schedRes?.ok && Array.isArray(schedRes.body.tasks) ? schedRes.body.tasks : [];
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
    if (bodyEl) bodyEl.scrollTop = 0;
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

  function actionKey(button: HTMLButtonElement): string {
    const d = button.dataset;
    if (d.dutyResolve) return `inbox:${d.dutyResolve}`;
    if (d.dutyToggleSched || d.dutyRunSched) return `sched:${d.dutyToggleSched || d.dutyRunSched}`;
    if (d.dutyToggleTrigger || d.dutyRunTrigger) return `trigger:${d.dutyToggleTrigger || d.dutyRunTrigger}`;
    return '';
  }

  function syncPending(): void {
    bodyEl?.querySelectorAll('button').forEach((button) => {
      const key = actionKey(button);
      if (key) {
        button.disabled = pending.has(key);
        button.setAttribute('aria-busy', String(button.disabled));
      }
    });
  }

  async function perform(button: HTMLButtonElement, path: string, init: RequestInit,
    success: (body: { triggered?: boolean; actionOutcome?: string }) => string): Promise<void> {
    const key = actionKey(button);
    if (destroyed || !key || pending.has(key)) return;
    pending.add(key);
    syncPending();
    try {
      const result = await fetchDaemonJson<Parameters<typeof success>[0]>(session, path, init);
      if (!destroyed) onToast(result.ok ? success(result.body) : h5Copy().actionFailed);
    } catch {
      if (!destroyed) onToast(h5Copy().actionUnconfirmed);
    } finally {
      await refresh();
      pending.delete(key);
      if (!destroyed) syncPending();
    }
  }

  bodyEl?.addEventListener('click', (event) => {
    const target = event.target as Element | null;
    if (target?.closest('[data-duty-retry]')) {
      void refresh();
      return;
    }
    if (target?.closest('[data-duty-watches]')) {
      tabsEl?.querySelector<HTMLButtonElement>('[data-duty-sub="tasks"]')?.click();
      return;
    }
    if (target?.closest('[data-duty-paused]')) {
      showPaused = !showPaused;
      return render();
    }
    if (target?.closest('[data-duty-more]')) {
      historyLimit += 10;
      return render();
    }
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
      if (found) openTargetChat({ workspaceId: GLOBAL_CHAT_STORE_ID, sessionId: found.lastSessionId || `sched-${found.id}`, title: found.title });
      return;
    }
    const resolveBtn = target?.closest<HTMLButtonElement>('[data-duty-resolve]');
    if (resolveBtn?.dataset.dutyResolve) {
      const id = resolveBtn.dataset.dutyResolve;
      const actionId = resolveBtn.dataset.dutyAction;
      const copy = h5Copy();
      void perform(resolveBtn, `/v1/inbox/${encodeURIComponent(id)}/resolve`, {
        method: 'POST', body: JSON.stringify(actionId ? { actionId } : { note: copy.confirmed }),
      }, (body) => body.actionOutcome || copy.handled);
      return;
    }
    const button = target?.closest<HTMLButtonElement>('button');
    if (!button) return;
    const d = button.dataset;
    const scheduled = d.dutyRunSched || d.dutyToggleSched;
    const id = scheduled || d.dutyRunTrigger || d.dutyToggleTrigger;
    if (!id) return;
    const copy = h5Copy();
    const path = `/v1/${scheduled ? 'scheduled/tasks' : 'triggers'}/${encodeURIComponent(id)}`;
    if (d.dutyRunSched || d.dutyRunTrigger) {
      void perform(button, `${path}/run`, { method: 'POST' }, (body) => {
        if (scheduled) return copy.taskRunSuccess;
        return body.triggered ? copy.triggerMatched : copy.triggerNoMatch;
      });
    } else {
      const enabled = d.enabled !== '1';
      void perform(button, path, { method: 'PATCH', body: JSON.stringify({ enabled }) },
        () => !enabled ? copy.pausedToast : scheduled ? copy.resumedScheduled : copy.resumedWatch);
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
      releaseOverlay?.();
      releaseOverlay = null;
      window.clearInterval(pollTimer);
    },
  };
}
