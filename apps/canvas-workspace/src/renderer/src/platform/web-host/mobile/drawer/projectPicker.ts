import { isEnglishUi } from '../h5Copy';
import { bindRecentSessions, type RecentOptions } from '../recentSessions';

export function bindProjectPicker(
  panel: HTMLElement,
  opts: RecentOptions & { usesGlobalChat: boolean; onNewChat?: () => void },
  close: () => void,
  signal: AbortSignal,
) {
  const newChat = panel.querySelector<HTMLButtonElement>('[data-drawer-new]');
  newChat?.addEventListener('click', () => {
    close();
    opts.onNewChat?.();
  });
  const picker = panel.querySelector<HTMLButtonElement>('[data-drawer-projects]')!;
  const projects = panel.querySelector<HTMLElement>('#pulse-h5-projects')!;
  const history = panel.querySelector<HTMLElement>('.pulse-h5-drawer-section')!;
  const search = panel.querySelector<HTMLInputElement>('.pulse-h5-drawer-search')!;
  const retry = panel.querySelector<HTMLButtonElement>('[data-retry-projects]');
  retry?.addEventListener('click', () => void opts.retryManifest?.(search, signal));
  const recent = bindRecentSessions(panel, retry ? { ...opts, retryManifest: undefined } : opts, close, signal);
  const searchLabel = search.placeholder;
  const agent = document.documentElement.dataset.pulseH5Tab === 'chat';
  const en = isEnglishUi();
  const projectSearch = agent ? (en ? 'Search workspaces' : '搜索工作区') : (en ? 'Search projects' : '搜索项目');
  const heading = picker.querySelector('span');
  const current = heading?.textContent ?? '';
  const actionLabel = picker.getAttribute('aria-label') ?? '';
  const devices = panel.querySelector<HTMLDetailsElement>('.pulse-h5-connections');
  const edit = panel.querySelector<HTMLButtonElement>('[data-edit-workspaces]');
  function setEditing(editing: boolean) {
    if (!edit) return;
    edit.setAttribute('aria-pressed', String(editing));
    edit.textContent = editing ? (en ? 'Done' : '完成') : (en ? 'Edit' : '编辑');
    projects.toggleAttribute('data-editing', editing);
  }
  edit?.addEventListener('click', () => setEditing(!projects.hasAttribute('data-editing')));
  let chatQuery = opts.query;
  let projectQuery = '';
  function showProjects(expanded: boolean) {
    if (expanded) chatQuery = search.value;
    else projectQuery = search.value;
    picker.setAttribute('aria-expanded', String(expanded));
    if (agent && heading) {
      const back = en ? 'Back to chats' : '返回会话';
      heading.textContent = expanded ? (opts.usesGlobalChat ? back : (en ? 'Workspaces' : '工作区')) : current;
      picker.setAttribute('aria-label', expanded ? heading.textContent : actionLabel);
      if (devices) devices.open = false;
      projects.querySelector('.is-active')?.setAttribute('aria-current', 'true');
      const tools = search.closest<HTMLElement>('.pulse-h5-drawer-tools');
      if (tools) tools.hidden = expanded && !projects.querySelector('[data-drawer-ws]');
    }
    if (edit) edit.hidden = !expanded;
    setEditing(false);
    projects.hidden = !expanded;
    history.hidden = expanded;
    if (newChat) newChat.hidden = expanded;
    search.placeholder = expanded ? projectSearch : searchLabel;
    search.setAttribute('aria-label', search.placeholder);
    search.value = expanded ? projectQuery : chatQuery;
    recent.filterProjects(projectQuery);
  }
  if (opts.usesGlobalChat) {
    picker.onclick = () => showProjects(projects.hidden);
  } else {
    showProjects(true);
    picker.disabled = true;
  }
}
