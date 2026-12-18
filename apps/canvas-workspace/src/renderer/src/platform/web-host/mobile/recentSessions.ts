import type { AgentSessionInfo } from '../../../../../shared/agent-chat';
import type { PageSession } from './taskReturn';
import './recentSessions.css';

export interface RecentOptions {
  query: string;
  scopes: { id: string; name: string }[];
  storeId?: string;
  page?: PageSession;
  listSessions: (id: string) => Promise<AgentSessionInfo[]>;
  openSession: (target: PageSession) => boolean;
  retryManifest?: (search: HTMLInputElement, signal: AbortSignal) => Promise<void>;
}

function action(label: string, click: () => void) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.onclick = click;
  return button;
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
  let pending: PageSession | undefined;
  let failedTarget: PageSession | undefined;
  let activePage = opts.page;
  let timer = 0;
  let frame = 0;
  let limit = 8;
  const dateFormat = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric' });
  // Stored previews can end in a truncated mention. Keep its internal IDs out of the menu.
  function displayText(value = '') {
    return value.replace(/@\[([^\]]*)(\]|$)/g, (_, marker: string, end: string) => {
      const label = marker.indexOf('|');
      return end && label >= 0 ? marker.slice(label + 1) : '…';
    }).replace(/\s+/g, ' ').trim();
  }

  function formatSession(session: AgentSessionInfo) {
    const preview = displayText(session.preview);
    const title = displayText(session.title) || preview || '未命名对话';
    const time = session.updatedAt ?? (Date.parse(session.date) || 0);
    return {
      session,
      preview,
      title,
      time,
      haystack: [title, preview].join(' ').toLowerCase(),
    };
  }
  const groups = opts.scopes.map(scope => ({
    ...scope,
    sessions: [] as ReturnType<typeof formatSession>[],
    loading: true,
    failed: false,
  }));

  function fail(target: PageSession) {
    pending = undefined;
    failedTarget = target;
    status.replaceChildren('未能打开会话', action('重试', () => select(target)));
  }

  function select(target: PageSession) {
    if (pending || signal.aborted) return;
    if (activePage?.workspaceId === target.workspaceId && activePage.sessionId === target.sessionId) {
      close();
      return;
    }
    failedTarget = undefined;
    activePage = undefined;
    pending = target;
    status.textContent = '正在打开会话…';
    section.scrollTop = 0;
    timer = window.setTimeout(() => fail(target), 10000);
    if (!opts.openSession(target)) {
      window.clearTimeout(timer);
      fail(target);
    }
  }

  const resolved = (event: Event) => {
    const detail = (event as CustomEvent<PageSession>).detail;
    const target = pending ?? failedTarget;
    if (target && detail?.workspaceId === target.workspaceId && detail.sessionId === target.sessionId) close();
  };
  window.addEventListener('pulse-h5-session-resolved', resolved);
  signal.addEventListener('abort', () => {
    window.clearTimeout(timer);
    window.cancelAnimationFrame(frame);
    window.removeEventListener('pulse-h5-session-resolved', resolved);
  });

  function render() {
    const query = search.value.trim().toLowerCase();
    for (const row of rows) row.hidden = !row.textContent?.toLowerCase().includes(query);
    for (const label of list.querySelectorAll<HTMLElement>('.pulse-h5-drawer-folder, .pulse-h5-drawer-label')) {
      label.hidden = Boolean(query);
    }
    const hasWorkspace = rows.some(row => !row.hidden);
    const hideWorkspaces = Boolean(query) && !hasWorkspace;
    list.hidden = hideWorkspaces;
    const workspaceLabel = list.previousElementSibling;
    if (workspaceLabel instanceof HTMLElement) workspaceLabel.hidden = hideWorkspaces;
    section.classList.toggle('is-searching', Boolean(query));
    const matches = groups.flatMap(group => {
      const scopeMatches = group.name.toLowerCase().includes(query);
      return group.sessions
        .filter(item => scopeMatches || item.haystack.includes(query))
        .map(item => ({ ...item, workspaceId: group.id, name: group.name }));
    }).sort((a, b) => b.time - a.time);
    results.replaceChildren();
    if (opts.retryManifest) {
      results.append(action('工作区未加载，重试', () => void opts.retryManifest?.(search, signal)));
    }
    if (groups.length) {
      const heading = document.createElement('div');
      heading.className = 'pulse-h5-drawer-label';
      heading.textContent = '最近会话';
      results.append(heading);
    }
    const failed = groups.filter(group => group.failed);
    if (failed.length) {
      results.append(action('部分会话加载失败，重试', () => void load(failed)));
    }
    for (const { workspaceId, name, session, title, preview, time } of matches.slice(0, limit)) {
      const { sessionId } = session;
      const row = action('', () => select({ workspaceId, sessionId }));
      row.className = 'pulse-h5-recent-row';
      row.dataset.selectSession = sessionId;
      const active = opts.page ? opts.page.workspaceId === workspaceId && opts.page.sessionId === sessionId
        : session.isCurrent;
      if (active && opts.storeId === workspaceId) row.setAttribute('aria-current', 'true');
      const text = document.createElement('span');
      text.textContent = title;
      const meta = document.createElement('small');
      meta.textContent = preview && preview !== title ? name + ' · ' + preview : name;
      const date = document.createElement('time');
      date.textContent = time && Number.isFinite(new Date(time).getTime()) ? dateFormat.format(time) : '';
      row.append(text, date, meta);
      results.append(row);
    }
    if (matches.length > limit) {
      results.append(action('显示更多会话', () => {
        limit += 30;
        render();
      }));
    }
    if (groups.some(group => group.loading)) results.append('正在加载会话…');
    else if (!matches.length && !failed.length) {
      if (hideWorkspaces) results.append('没有匹配的结果');
      else if (!query && groups.length) results.append('暂无最近会话');
    }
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
        group.sessions = sessions.filter(session => session.sessionId && session.messageCount > 0).map(formatSession);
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
    if (failedTarget) {
      status.replaceChildren();
      failedTarget = undefined;
    }
    limit = 8;
    section.scrollTop = 0;
    render();
  };
  void load(groups);
}
