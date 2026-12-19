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
  const recent = bindRecentSessions(panel, opts, close, signal);
  const searchLabel = search.placeholder;
  const projectSearch = isEnglishUi() ? 'Search projects' : '搜索项目';
  let chatQuery = opts.query;
  let projectQuery = '';
  function showProjects(expanded: boolean) {
    if (expanded) chatQuery = search.value;
    else projectQuery = search.value;
    picker.setAttribute('aria-expanded', String(expanded));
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
