import { h5Copy } from './h5Copy';
import { getInitialLanguage } from './language';
import './tabShortcuts.css';

const icon = (body: string) =>
  `<svg class="pulse-h5-tab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

const ICONS = {
  chat: icon('<path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/>'),
  today: icon('<rect x="3.5" y="5" width="17" height="15.5" rx="2.5"/><path d="M8 3v4M16 3v4M3.5 10h17M8.5 14.5l2.2 2.2 4.3-4.3"/>'),
  cards: icon('<rect x="3" y="4" width="7" height="7" rx="1.5"/><rect x="14" y="4" width="7" height="10" rx="1.5"/><rect x="3" y="14" width="7" height="6" rx="1.5"/><rect x="14" y="17" width="7" height="3" rx="1.5"/>'),
  canvas: icon('<rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="9" cy="10" r="2"/><path d="M11 10h4a2 2 0 0 1 2 2v2"/><circle cx="17" cy="16" r="2"/>'),
};

type Tab = keyof typeof ICONS;

// The web host mounts before I18nProvider replaces index.html's default lang="en".
function initialCopy() {
  const lang = document.documentElement.lang;
  return !lang || lang === 'en' ? h5Copy(getInitialLanguage() === 'en') : h5Copy();
}

export function renderMobileTabbarHtml(showToday: boolean): string {
  const copy = initialCopy();
  const tab = (id: Tab) => {
    const action = id === 'today' ? 'data-h5-today-tab' : `data-h5-tab="${id}"`;
    const badge = id === 'today'
      ? '<span class="pulse-h5-tab-badge" data-h5-today-badge hidden></span>'
      : '';
    return `<button type="button" class="pulse-h5-tab" ${action}>${ICONS[id]}<span>${copy[id]}</span>${badge}</button>`;
  };
  return `
    <nav class="pulse-h5-tabbar" aria-label="${copy.navigation}">
      ${tab('chat')}
      ${showToday ? tab('today') : ''}
      ${tab('cards')}
      ${tab('canvas')}
    </nav>`;
}

// Keep the shell's mount hook. Native buttons handle taps and keyboard activation.
export function installTabShortcuts(host: HTMLElement): () => void {
  const bar = host.querySelector<HTMLElement>('.pulse-h5-tabbar');
  if (!bar) return () => {};
  const today = bar.querySelector('[data-h5-today-tab]');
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
    bar.setAttribute('aria-label', copy.navigation);
    for (const button of bar.querySelectorAll<HTMLButtonElement>('.pulse-h5-tab')) {
      const id = (button.dataset.h5Tab ?? 'today') as Tab;
      const label = button.querySelector('span');
      if (label) label.textContent = copy[id];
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
  return () => observer.disconnect();
}
