import { type AgentSessionInfo, GLOBAL_CHAT_STORE_ID } from '../../../../../shared/agent-chat';
import type { H5SessionState } from './attention';
import type { H5DraftSummary } from './chatDraftBridge';
import { h5Copy, isEnglishUi } from './h5Copy';
import type { PageSession } from './taskReturn';
import { action, addSessionActions, type SessionChange } from './drawer/sessionActions';
import './recentSessions.css';

type RowState = H5SessionState | 'draft';

export interface RecentOptions {
  query: string;
  scopes: { id: string; name: string }[];
  storeId?: string;
  page?: PageSession;
  /** The conversation on screen, so a truncated narrow-screen title can be checked here. */
  currentChat?: { title: string; scope: string };
  listSessions: (id: string) => Promise<AgentSessionInfo[]>;
  openSession: (target: PageSession) => boolean;
  changeSession?: (
    target: PageSession,
    change: SessionChange,
  ) => Promise<{ ok: boolean; activeSessionId?: string | null }>;
  onCurrentRenamed?: (title: string) => void;
  retryManifest?: (search: HTMLInputElement, signal: AbortSignal) => Promise<void>;
  sessionState?: (workspaceId: string, sessionId: string) => H5SessionState | undefined;
  drafts?: () => H5DraftSummary[];
  /** Resume a draft that was typed before its conversation had an ID. */
  resumeDraft?: (storeId: string) => void;
}

interface RecentRow {
  workspaceId: string;
  name: string;
  title: string;
  meta: string;
  time: number;
  haystack: string;
  state?: RowState;
  sessionId?: string;
  current?: boolean;
  /** Known only from a local draft: the host list has not returned this conversation. */
  local?: boolean;
  pinned?: boolean;
}

export function bindRecentSessions(panel: HTMLElement, opts: RecentOptions, close: () => void, signal: AbortSignal) {
  const search = panel.querySelector<HTMLInputElement>('.pulse-h5-drawer-search')!;
  const results = panel.querySelector<HTMLElement>('.pulse-h5-recent')!;
  const list = panel.querySelector<HTMLElement>('.pulse-h5-drawer-list')!;
  const section = panel.querySelector<HTMLElement>('.pulse-h5-drawer-section')!;
  const rows = Array.from(list.querySelectorAll<HTMLElement>('.pulse-h5-drawer-row'));
  const status = document.createElement('div');
  status.setAttribute('role', 'status');
  status.className = 'pulse-h5-recent-status';
  results.before(status);
  search.value = opts.query;
  let chatQuery = opts.query;
  let pending: PageSession | undefined;
  let activePage = opts.page;
  let currentChat = opts.currentChat;
  let changing = false;
  let timer = 0;
  let frame = 0;
  let limit = 8;
  const localOnly = new Set<string>();
  const rowKey = (target: PageSession) => JSON.stringify([target.workspaceId, target.sessionId]);
  const copy = h5Copy();
  const dateFormat = new Intl.DateTimeFormat(document.documentElement.lang || 'zh-CN', { month: 'short', day: 'numeric' });
  // Stored previews can end in a truncated mention. Keep its internal IDs out of the menu.
  function displayText(value = '') {
    return value.replace(/@\[([^\]]*)(\]|$)/g, (_, marker: string, end: string) => {
      const label = marker.indexOf('|');
      return end && label >= 0 ? marker.slice(label + 1) : '…';
    }).replace(/\s+/g, ' ').trim();
  }

  function formatSession(session: AgentSessionInfo) {
    const preview = displayText(session.preview);
    const title = displayText(session.title) || preview || copy.untitled;
    const time = session.updatedAt ?? (Date.parse(session.date) || 0);
    return {
      session,
      preview,
      title,
      time,
      haystack: [title, preview].join(' ').toLowerCase(),
    };
  }
  // The global drawer can open sessions across the authorized manifest without switching the canvas.
  const scopes = opts.storeId && opts.storeId !== GLOBAL_CHAT_STORE_ID
    ? opts.scopes.filter(scope => scope.id === opts.storeId) : opts.scopes;
  const groups = scopes.map(scope => ({
    ...scope,
    sessions: [] as ReturnType<typeof formatSession>[],
    loading: true,
    failed: false,
  }));

  function stopWaiting() {
    pending = undefined;
    window.clearTimeout(timer);
    status.replaceChildren();
  }

  function sameSession(current: PageSession | undefined, target: PageSession) {
    return current && current.workspaceId === target.workspaceId && current.sessionId === target.sessionId;
  }

  function offerRetry(target: PageSession, message: string) {
    const retry = action(copy.retry, () => {
      if (!status.contains(retry)) return;
      stopWaiting();
      select(target);
    });
    status.replaceChildren(message, retry);
  }

  function fail(target: PageSession) {
    if (pending !== target) return;
    stopWaiting();
    // The draft stays in the store either way, so say so for a conversation the host did not list.
    offerRetry(target, localOnly.has(rowKey(target)) ? copy.localOpenFailed : copy.openFailed);
  }

  function select(target: PageSession) {
    if (signal.aborted || changing || sameSession(pending, target)) return;
    if (sameSession(activePage, target)) {
      close();
      return;
    }
    stopWaiting();
    activePage = undefined;
    pending = target;
    status.textContent = copy.opening;
    section.scrollTop = 0;
    // A slow request may still succeed while the retry action is visible.
    timer = window.setTimeout(() => {
      if (pending === target) offerRetry(target, copy.stillOpening);
    }, 2000);
    try {
      if (opts.openSession(target)) return;
      // The shell refuses only targets this host cannot open, so say so instead of a bare failure.
      stopWaiting();
      offerRetry(target, copy.openUnavailable);
    } catch {
      fail(target);
    }
  }

  const onResult = (event: Event) => {
    const detail = (event as CustomEvent<PageSession>).detail;
    if (!pending || !detail || !sameSession(pending, detail)) return;
    if (event.type === 'pulse-h5-session-failed') fail(pending);
    else close();
  };
  window.addEventListener('pulse-h5-session-resolved', onResult);
  window.addEventListener('pulse-h5-session-failed', onResult);
  signal.addEventListener('abort', () => {
    stopWaiting();
    window.cancelAnimationFrame(frame);
    window.removeEventListener('pulse-h5-session-resolved', onResult);
    window.removeEventListener('pulse-h5-session-failed', onResult);
  });

  function filterProjects(value: string) {
    const query = value.trim().toLowerCase();
    const matches = (node?: Element | null) => node?.textContent?.toLowerCase().includes(query);
    for (const row of rows) {
      const device = row.closest('.pulse-h5-device-group')?.querySelector('.pulse-h5-drawer-label');
      const folder = row.closest('.pulse-h5-folder-group')?.querySelector('.pulse-h5-drawer-folder');
      row.hidden = !matches(row) && !matches(device) && !matches(folder);
    }
    for (const group of list.querySelectorAll<HTMLElement>('.pulse-h5-device-group, .pulse-h5-folder-group')) {
      group.hidden = !group.querySelector('.pulse-h5-drawer-row:not([hidden])');
    }
    for (const label of list.querySelectorAll<HTMLElement>(':scope > .pulse-h5-drawer-folder, :scope > .pulse-h5-drawer-label')) {
      label.hidden = Boolean(query);
    }
    list.hidden = Boolean(query) && rows.every(row => row.hidden);
    const noMatch = panel.querySelector<HTMLElement>('[data-no-workspaces]');
    if (noMatch) noMatch.hidden = !list.hidden;
    const workspaceLabel = list.previousElementSibling;
    if (workspaceLabel instanceof HTMLElement && workspaceLabel.matches('.pulse-h5-drawer-label')) {
      workspaceLabel.hidden = list.hidden;
    }
  }

  function render() {
    const query = chatQuery.trim().toLowerCase();
    const matches = collectRows()
      .filter(row => !query || row.name.toLowerCase().includes(query) || row.haystack.includes(query))
      .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.time - a.time);
    results.replaceChildren();
    if (currentChat?.title && !query) {
      const current = document.createElement('div');
      current.className = 'pulse-h5-recent-current';
      current.textContent = copy.current(currentChat.title, currentChat.scope);
      results.append(current);
    }
    if (opts.retryManifest) {
      results.append(action(copy.manifestRetry, () => void opts.retryManifest?.(search, signal)));
    }
    if (groups.length && (query || document.documentElement.dataset.pulseH5Tab !== 'chat')) {
      const heading = document.createElement('div');
      heading.className = 'pulse-h5-drawer-label';
      heading.textContent = copy.recentHeading;
      results.append(heading);
    }
    const failed = groups.filter(group => group.failed);
    if (failed.length) {
      results.append(action(copy.partialFailed, () => void load(failed)));
    }
    const grouped = document.documentElement.dataset.pulseH5Tab === 'chat' && !query;
    const today = new Date().setHours(0, 0, 0, 0);
    let previous = '';
    for (const item of matches.slice(0, limit)) {
      const section = item.pinned ? 'pinned' : item.time >= today ? 'today' : 'earlier';
      if (grouped && section !== previous) {
        const label = document.createElement('div');
        label.className = 'pulse-h5-drawer-label';
        const names = isEnglishUi()
          ? { pinned: 'Pinned', today: 'Today', earlier: 'Earlier' }
          : { pinned: '置顶', today: '今天', earlier: '更早' };
        label.textContent = names[section];
        results.append(label);
        previous = section;
      }
      results.append(renderRow(item));
    }
    if (matches.length > limit) {
      results.append(action(copy.showMore, () => {
        limit += 30;
        render();
      }));
    }
    if (groups.some(group => group.loading)) results.append(copy.loading);
    else if (!matches.length && !failed.length) {
      if (query) results.append(copy.noMatch);
      else if (!query && groups.length) results.append(copy.noRecent);
    }
  }

  /** Sessions with messages, plus drafts the user has not sent yet, with live run state. */
  function collectRows(): RecentRow[] {
    const drafts = opts.drafts?.() ?? [];
    localOnly.clear();
    // Groups are the authorized scopes, so a draft from another host or project never becomes a row.
    return groups.flatMap(group => {
      const own = drafts.filter(draft => draft.storeId === group.id);
      const rows = group.sessions.flatMap(({ session, title, preview, time, haystack }): RecentRow[] => {
        const { sessionId } = session;
        const draft = own.find(entry => entry.sessionId === sessionId);
        if (!session.messageCount && !draft) return [];
        const shown = draft ? `${copy.draft}：${draft.text}` : preview && preview !== title ? preview : '';
        return [{
          workspaceId: group.id,
          name: group.name,
          sessionId,
          title: session.messageCount ? title : copy.newChat,
          pinned: session.pinned,
          meta: shown ? `${group.name} · ${shown}` : group.name,
          time: Math.max(time, draft?.updatedAt ?? 0),
          haystack: draft ? `${haystack} ${draft.text.toLowerCase()}` : haystack,
          state: opts.sessionState?.(group.id, sessionId) ?? (draft ? 'draft' : undefined),
          current: opts.page
            ? opts.page.workspaceId === group.id && opts.page.sessionId === sessionId
            : session.isCurrent,
        }];
      });
      // A new conversation can hold a draft before the host lists it (no messages yet, or a stale list).
      const listed = new Set(group.sessions.map(item => item.session.sessionId));
      for (const draft of own) {
        if (group.loading || !draft.sessionId || listed.has(draft.sessionId)) continue;
        const target = { workspaceId: group.id, sessionId: draft.sessionId };
        localOnly.add(rowKey(target));
        rows.push({
          ...target,
          name: group.name,
          title: copy.newChat,
          meta: `${group.name} · ${copy.draft}：${draft.text}`,
          time: draft.updatedAt,
          haystack: draft.text.toLowerCase(),
          state: opts.sessionState?.(group.id, draft.sessionId) ?? 'draft',
          current: opts.page?.workspaceId === group.id && opts.page.sessionId === draft.sessionId,
          local: true,
        });
      }
      const unstarted = own.find(draft => !draft.sessionId);
      if (unstarted && opts.resumeDraft) {
        rows.push({
          workspaceId: group.id,
          name: group.name,
          title: copy.unstartedDraft,
          meta: unstarted.text ? `${group.name} · ${copy.draft}：${unstarted.text}` : group.name,
          time: unstarted.updatedAt,
          haystack: unstarted.text.toLowerCase(),
          state: 'draft',
        });
      }
      return rows;
    });
  }

  function renderRow(item: RecentRow) {
    const { workspaceId, sessionId } = item;
    const row = action('', () => {
      if (sessionId) return select({ workspaceId, sessionId });
      close();
      opts.resumeDraft?.(workspaceId);
    });
    row.className = 'pulse-h5-recent-row';
    if (sessionId) row.dataset.selectSession = sessionId;
    if (item.local) row.dataset.localDraft = '';
    if (!sessionId) row.dataset.resumeDraft = workspaceId;
    if (item.current && opts.storeId === workspaceId) row.setAttribute('aria-current', 'true');
    const text = document.createElement('span');
    text.textContent = item.title;
    const meta = document.createElement('small');
    meta.textContent = item.meta;
    row.append(text, item.state ? renderState(item.state) : renderDate(item.time), meta);
    if (item.pinned) row.dataset.pinned = '';
    const change = opts.changeSession;
    if (!change || !sessionId || item.local) return row;
    return addSessionActions(row, item.title, Boolean(item.pinned), async request => {
      if (signal.aborted || pending || changing) return false;
      const group = groups.find(group => group.id === workspaceId);
      if (!group) return false;
      const index = group.sessions.findIndex(entry => entry.session.sessionId === sessionId);
      if (index < 0) return false;
      changing = true;
      const target = { workspaceId, sessionId };
      const current = item.current && opts.storeId === workspaceId;
      if (request.kind === 'delete' && current) {
        request.nextSessionId = group.sessions.find(entry => entry.session.sessionId !== sessionId)?.session.sessionId ?? null;
      }
      const result = await change(target, request).catch(() => undefined);
      changing = false;
      if (!result?.ok || signal.aborted) return false;
      if (request.kind === 'delete') {
        group.sessions.splice(index, 1);
        if (current) {
          currentChat = undefined;
          activePage = undefined;
          if (result.activeSessionId) select({ workspaceId, sessionId: result.activeSessionId });
        }
      } else {
        if (current && currentChat && request.kind === 'rename') {
          currentChat = { ...currentChat, title: request.title };
          opts.onCurrentRenamed?.(request.title);
        }
        const { session } = group.sessions[index];
        group.sessions[index] = formatSession(request.kind === 'pin'
          ? { ...session, pinned: request.pinned }
          : { ...session, title: request.title });
      }
      render();
      return true;
    });
  }

  function renderState(state: RowState) {
    const badge = document.createElement('em');
    badge.className = 'pulse-h5-recent-state';
    badge.dataset.state = state;
    badge.textContent = {
      reply: copy.needsReply,
      approval: copy.needsApproval,
      running: copy.running,
      draft: copy.draft,
    }[state];
    return badge;
  }

  function renderDate(time: number) {
    const date = document.createElement('time');
    date.textContent = time && Number.isFinite(new Date(time).getTime()) ? dateFormat.format(time) : '';
    return date;
  }

  async function load(batch: typeof groups) {
    for (const group of batch) {
      group.loading = true;
      group.failed = false;
    }
    render();
    await Promise.all(batch.map(async group => {
      try {
        const sessions = await opts.listSessions(group.id);
        if (signal.aborted) return;
        // Empty conversations stay so a draft typed into one can be found again.
        group.sessions = sessions.filter(session => session.sessionId).map(formatSession);
      } catch {
        group.failed = true;
      }
      group.loading = false;
      if (!signal.aborted && !frame) {
        frame = window.requestAnimationFrame(() => {
          frame = 0;
          if (!signal.aborted) render();
        });
      }
    }));
  }

  search.oninput = () => {
    filterProjects(search.value);
    if (section.hidden) return;
    chatQuery = search.value;
    stopWaiting();
    limit = 8;
    section.scrollTop = 0;
    render();
  };
  void load(groups);
  return { filterProjects };
}
