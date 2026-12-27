import { h5Copy } from './h5Copy';
import { getInitialLanguage } from './language';

type Tab = 'chat' | 'today' | 'cards' | 'canvas';

// The web host mounts before I18nProvider replaces index.html's default lang="en".
function initialCopy() {
  const lang = document.documentElement.lang;
  return !lang || lang === 'en' ? h5Copy(getInitialLanguage() === 'en') : h5Copy();
}

export function renderMobileTabbarHtml(_showToday: boolean): string {
  // Navigation now lives in the unified topbar (Project Router drawer + Worker/Today + Cards/Canvas).
  return '';
}

// Keeps i18n labels and accessible status descriptions in sync for topbar navigation controls.
export function installTabShortcuts(host: HTMLElement): () => void {
  const today = host.querySelector<HTMLButtonElement>('[data-h5-today-tab]');
  let copy = initialCopy();

  function syncTodayLabel() {
    // attention.ts can refresh before React sets lang. Its accessible label
    // keeps the exact count even when the visible badge reads 99+.
    const current = today?.getAttribute('aria-label');
    if (!today || !current) return;
    const count = current.match(/\d+$/)?.[0];
    let label = copy.today;
    if (count) label += ` · ${copy.pending} ${count}`;
    else if (current.includes(' · ')) label += ` · ${copy.statusUnknown}`;
    if (current !== label) today.setAttribute('aria-label', label);
  }

  const syncLabels = () => {
    for (const button of host.querySelectorAll<HTMLButtonElement>('[data-h5-tab], [data-h5-today-tab]')) {
      const id = (button.dataset.h5Tab ?? 'today') as Tab;
      if (!(id in copy)) continue;
      const label = button.querySelector<HTMLElement>('[data-h5-tab-label]');
      if (label) label.textContent = copy[id];
      if (!button.hasAttribute('data-h5-today-tab') && button.hasAttribute('aria-label')) {
        button.setAttribute('aria-label', copy[id]);
      }
    }
    for (const tablist of host.querySelectorAll<HTMLElement>('[role="tablist"]')) {
      tablist.setAttribute('aria-label', copy.navigation);
    }
    const openDrawer = host.querySelector<HTMLElement>('[data-h5-action="open-drawer"]');
    if (openDrawer) openDrawer.setAttribute('aria-description', copy.openDrawerDesc);
    for (const btn of host.querySelectorAll<HTMLElement>('[data-h5-action="chat-new"]')) {
      btn.setAttribute('aria-label', copy.newChat);
    }
    for (const btn of host.querySelectorAll<HTMLElement>('[data-h5-action="quick-create"]')) {
      btn.setAttribute('aria-label', copy.createCard);
    }
    for (const btn of host.querySelectorAll<HTMLElement>('[data-h5-cards-topbar] [data-h5-action="more"]')) {
      btn.setAttribute('aria-label', copy.connectionAndMore);
    }
    for (const btn of host.querySelectorAll<HTMLElement>('[data-h5-canvas-topbar] [data-h5-action="more"]')) {
      btn.setAttribute('aria-label', copy.more);
    }
    const keyboardBack = host.querySelector<HTMLElement>('.pulse-h5-keyboard-back');
    if (keyboardBack) keyboardBack.textContent = `‹ ${copy.back}`;
    const todaySheet = host.querySelector<HTMLElement>('.pulse-h5-today-sheet');
    if (todaySheet) todaySheet.setAttribute('aria-label', copy.todayAndWatches);
    const search = host.querySelector<HTMLInputElement>('#pulse-h5-search');
    if (search) {
      search.placeholder = copy.searchCardsPlaceholder;
      search.setAttribute('aria-label', copy.searchCardsPlaceholder);
    }
    const readerBack = host.querySelector<HTMLButtonElement>('[data-h5-view="reader"] [data-h5-action="back"]');
    if (readerBack) {
      readerBack.setAttribute('aria-label', copy.back);
      const span = readerBack.querySelector('span');
      if (span) span.textContent = copy.back;
    }
    const locate = host.querySelector<HTMLButtonElement>('[data-h5-action="locate-node"]');
    if (locate) locate.textContent = copy.locate;
    const toggleEdit = host.querySelector<HTMLButtonElement>('[data-h5-action="toggle-edit"]');
    if (toggleEdit) {
      toggleEdit.textContent = toggleEdit.dataset.h5Editing === 'true' ? copy.cancel : copy.edit;
    }
    const askNode = host.querySelector<HTMLButtonElement>('[data-h5-action="ask-node"]');
    if (askNode) askNode.textContent = copy.askAgent;
    const dutyRefresh = host.querySelector<HTMLButtonElement>('[data-h5-action="duty-refresh"]');
    if (dutyRefresh) {
      dutyRefresh.textContent = copy.refresh;
      dutyRefresh.setAttribute('aria-label', copy.refresh);
    }
    const dutyClose = host.querySelector<HTMLButtonElement>('[data-h5-action="close-today"]');
    if (dutyClose) {
      dutyClose.textContent = copy.close;
      dutyClose.setAttribute('aria-label', copy.close);
    }
    syncTodayLabel();
  };

  syncLabels();

  const observer = new MutationObserver(records => {
    if (records.some(record => record.attributeName === 'lang')) {
      copy = h5Copy();
      syncLabels();
    } else {
      syncTodayLabel();
    }
  });
  observer.observe(document.documentElement, { attributeFilter: ['lang'] });
  if (today) observer.observe(today, { attributeFilter: ['aria-label'] });
  return () => {
    observer.disconnect();
  };
}
