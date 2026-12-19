import { isEnglishUi } from './h5Copy';
import './tabShortcuts.css';

const LONG_PRESS_MS = 480;
/** Finger travel that turns a press into a swipe and cancels the shortcut. */
const MOVE_CANCEL_PX = 10;
const HEADER_WAIT_MS = 1500;
/** How long after a long press or a slide the release tap is ignored. */
const SWALLOW_MS = 600;
/** Real cards offered in the Cards shortcut menu. */
const CARD_SHORTCUTS = 4;

const icon = (body: string) =>
  `<svg class="pulse-h5-tab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

const ICONS = {
  chat: icon('<path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/>'),
  today: icon('<rect x="3.5" y="5" width="17" height="15.5" rx="2.5"/><path d="M8 3v4M16 3v4M3.5 10h17M8.5 14.5l2.2 2.2 4.3-4.3"/>'),
  cards: icon('<rect x="3" y="4" width="7" height="7" rx="1.5"/><rect x="14" y="4" width="7" height="10" rx="1.5"/><rect x="3" y="14" width="7" height="6" rx="1.5"/><rect x="14" y="17" width="7" height="3" rx="1.5"/>'),
  canvas: icon('<rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="9" cy="10" r="2"/><path d="M11 10h4a2 2 0 0 1 2 2v2"/><circle cx="17" cy="16" r="2"/>'),
};

/**
 * Floating bottom bar: Chat, Today, Cards, Canvas. Today has no
 * `data-h5-tab`: it opens the task sheet instead of switching the view, and
 * its owner fills the hidden badge.
 */
export function renderMobileTabbarHtml(showToday: boolean): string {
  const en = isEnglishUi();
  const tab = (id: 'chat' | 'cards' | 'canvas', label: string) =>
    `<button type="button" class="pulse-h5-tab" data-h5-tab="${id}">${ICONS[id]}<span>${label}</span></button>`;
  const today = showToday
    ? `<button type="button" class="pulse-h5-tab" data-h5-today-tab>${ICONS.today}<span>${en ? 'Today' : '今日'}</span><span class="pulse-h5-tab-badge" data-h5-today-badge hidden></span></button>`
    : '';
  return `
    <nav class="pulse-h5-tabbar" aria-label="${en ? 'Mobile navigation' : '移动端导航'}">
      ${tab('chat', en ? 'Chat' : '对话')}
      ${today}
      ${tab('cards', en ? 'Cards' : '卡片')}
      ${tab('canvas', en ? 'Canvas' : '画布')}
    </nav>`;
}

type ShortcutAction = { label: string; run: () => void };

function copy() {
  const en = isEnglishUi();
  return {
    recent: en ? 'Recent chats' : '最近会话',
    newChat: en ? 'New chat' : '新建对话',
    searchCards: en ? 'Search cards' : '搜索卡片',
    newCard: en ? 'New card' : '新建卡片',
    menu: en ? 'Shortcuts' : '快捷操作',
    hint: en ? 'Long press for shortcuts' : '长按打开快捷操作',
  };
}

/**
 * Long-press shortcuts on the bottom bar. Every action clicks a control the
 * shell already wired, so permissions and navigation rules stay in one place.
 * A long press never switches the tab under the finger, and a swipe cancels it.
 */
export function installTabShortcuts(host: HTMLElement): () => void {
  const bar = host.querySelector<HTMLElement>('.pulse-h5-tabbar');
  if (!bar) return () => {};
  const find = <T extends HTMLElement = HTMLButtonElement>(selector: string) => host.querySelector<T>(selector);
  const usable = (button: HTMLButtonElement | null): button is HTMLButtonElement =>
    Boolean(button && !button.disabled);
  const isTab = (tab: string) => document.documentElement.dataset.pulseH5Tab === tab;

  /** Our own clicks on bar buttons must never be taken for the user's release tap. */
  let bypass = false;
  function press(button: HTMLButtonElement | null) {
    if (!button) return;
    bypass = true;
    try {
      button.click();
    } finally {
      bypass = false;
    }
  }

  function showTab(tab: 'chat' | 'cards' | 'canvas') {
    if (!isTab(tab)) press(find(`.pulse-h5-tabbar [data-h5-tab="${tab}"]`));
  }

  /** The cards the grid shows now, in grid order, so a shortcut opens exactly what a tap would. */
  function cardShortcuts(): ShortcutAction[] {
    const cards = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-h5-cards] [data-h5-node]'));
    return cards.slice(0, CARD_SHORTCUTS).flatMap(card => {
      const id = card.dataset.h5Node;
      const label = card.querySelector('.pulse-h5-card-title')?.textContent?.trim();
      if (!id || !label) return [];
      return [{
        label,
        run: () => {
          showTab('cards');
          // The grid can re-render on the tab switch; open the current element for this card.
          const target = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-h5-cards] [data-h5-node]'))
            .find(item => item.dataset.h5Node === id);
          target?.click();
        },
      }];
    });
  }

  /** New chat needs the chat header of the visible surface; wait for it after a tab switch. */
  function newChat() {
    showTab('chat');
    const started = Date.now();
    const attempt = () => {
      const create = find('[data-h5-chat-topbar] [data-h5-action="chat-new"]');
      const ready = document.querySelector('[data-chat-surface][data-chat-store]');
      if (usable(create) && ready && isTab('chat')) {
        create.click();
        return;
      }
      if (Date.now() - started < HEADER_WAIT_MS && !disposed) pendingFrame = window.requestAnimationFrame(attempt);
    };
    window.cancelAnimationFrame(pendingFrame);
    attempt();
  }

  function actionsFor(button: HTMLButtonElement): ShortcutAction[] {
    const text = copy();
    if (button.dataset.h5TodayTab !== undefined) {
      // Today has one action: the one its own tap runs.
      return [{ label: '', run: () => press(button) }];
    }
    switch (button.dataset.h5Tab) {
      case 'chat': {
        const actions: ShortcutAction[] = [];
        const drawer = find('[data-h5-chat-topbar] [data-h5-action="open-drawer"]');
        if (usable(drawer)) actions.push({ label: text.recent, run: () => drawer.click() });
        if (find('[data-h5-chat-topbar] [data-h5-action="chat-new"]')) {
          actions.push({ label: text.newChat, run: newChat });
        }
        return actions;
      }
      case 'cards': {
        const actions: ShortcutAction[] = [...cardShortcuts(), {
          label: text.searchCards,
          run: () => {
            showTab('cards');
            find<HTMLInputElement>('#pulse-h5-search')?.focus({ preventScroll: true });
          },
        }];
        const create = find('[data-h5-view="cards"] [data-h5-action="quick-create"]');
        if (usable(create)) actions.push({ label: text.newCard, run: () => create.click() });
        return actions;
      }
      case 'canvas': {
        // The workspace list lives in the shared drawer; open it from the canvas bar.
        const drawer = find('[data-h5-canvas-topbar] [data-h5-action="open-drawer"]');
        if (!usable(drawer)) return [];
        return [{
          label: '',
          run: () => {
            drawer.click();
            const section = document.querySelector<HTMLElement>('.pulse-h5-drawer .pulse-h5-drawer-section');
            const first = section?.querySelector('.pulse-h5-drawer-list > :first-child');
            if (section && first && first.getBoundingClientRect().bottom > section.getBoundingClientRect().bottom) {
              section.querySelector('.pulse-h5-drawer-label')?.scrollIntoView({ block: 'start' });
            }
          },
        }];
      }
      default:
        return [];
    }
  }

  // --- Menu for tabs with more than one shortcut ---
  let menu: HTMLElement | null = null;
  let menuOwner: HTMLButtonElement | null = null;

  function closeMenu(restoreFocus = false) {
    if (!menu) return;
    menu.remove();
    menu = null;
    if (restoreFocus) menuOwner?.focus({ preventScroll: true });
    menuOwner?.removeAttribute('aria-expanded');
    menuOwner = null;
  }

  function openMenu(owner: HTMLButtonElement, actions: ShortcutAction[], focusFirst: boolean) {
    closeMenu();
    menu = document.createElement('div');
    menu.className = 'pulse-h5-tab-menu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', copy().menu);
    for (const item of actions) {
      const entry = document.createElement('button');
      entry.type = 'button';
      entry.setAttribute('role', 'menuitem');
      entry.textContent = item.label;
      entry.onclick = () => {
        closeMenu();
        item.run();
      };
      menu.append(entry);
    }
    menu.onkeydown = (event) => {
      const items = Array.from(menu?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      if (event.key === 'Escape') {
        event.preventDefault();
        closeMenu(true);
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const step = event.key === 'ArrowDown' ? 1 : -1;
        items[(index + step + items.length) % items.length]?.focus();
      }
    };
    host.append(menu);
    menuOwner = owner;
    owner.setAttribute('aria-expanded', 'true');
    // Anchor above the pressed tab and keep the menu inside the viewport.
    const tab = owner.getBoundingClientRect();
    const barTop = bar?.getBoundingClientRect().top ?? tab.top;
    const width = menu.offsetWidth || 160;
    const left = Math.min(Math.max(8, tab.left + tab.width / 2 - width / 2), window.innerWidth - width - 8);
    menu.style.left = `${Math.round(left)}px`;
    menu.style.bottom = `${Math.round(window.innerHeight - barTop + 8)}px`;
    if (focusFirst) menu.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
  }

  function trigger(button: HTMLButtonElement, fromKeyboard: boolean) {
    const actions = actionsFor(button);
    if (!actions.length) return false;
    navigator.vibrate?.(8);
    if (actions.length === 1) actions[0].run();
    else openMenu(button, actions, fromKeyboard);
    return true;
  }

  // --- Press tracking ---
  let timer = 0;
  let pendingFrame = 0;
  let pressed: {
    button: HTMLButtonElement;
    x: number;
    y: number;
    pointer: number;
    /** `fired` and `moved` presses must not end in a normal tab tap. */
    state: 'pending' | 'fired' | 'moved';
  } | null = null;
  let swallow = false;
  let swallowTimer = 0;
  let disposed = false;

  function stopTimer() {
    window.clearTimeout(timer);
    pressed?.button.classList.remove('is-pressing');
  }

  function cancelPress() {
    stopTimer();
    pressed = null;
  }

  function armSwallow() {
    swallow = true;
    window.clearTimeout(swallowTimer);
    swallowTimer = window.setTimeout(() => { swallow = false; }, SWALLOW_MS);
  }

  const tabFrom = (target: EventTarget | null) =>
    target instanceof Element ? target.closest<HTMLButtonElement>('.pulse-h5-tab') : null;

  const onPointerDown = (event: PointerEvent) => {
    if (!event.isPrimary || event.button > 0) return;
    const button = tabFrom(event.target);
    if (!button || !bar?.contains(button) || button.disabled) return;
    cancelPress();
    pressed = { button, x: event.clientX, y: event.clientY, pointer: event.pointerId, state: 'pending' };
    button.classList.add('is-pressing');
    timer = window.setTimeout(() => {
      const current = pressed;
      stopTimer();
      if (!current || !current.button.isConnected) return;
      // A tab without shortcuts keeps its normal tap.
      if (trigger(current.button, false)) current.state = 'fired';
      else pressed = null;
    }, LONG_PRESS_MS);
  };

  const onPointerMove = (event: PointerEvent) => {
    if (pressed?.state !== 'pending' || event.pointerId !== pressed.pointer) return;
    if (Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y) <= MOVE_CANCEL_PX) return;
    stopTimer();
    pressed.state = 'moved';
  };

  const onPointerEnd = (event: PointerEvent) => {
    if (!pressed || event.pointerId !== pressed.pointer) return;
    // The release after a long press or a slide must not switch tabs.
    if (pressed.state !== 'pending') armSwallow();
    cancelPress();
  };

  const onClickCapture = (event: MouseEvent) => {
    if (!swallow || bypass || !tabFrom(event.target)) return;
    swallow = false;
    window.clearTimeout(swallowTimer);
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  // Android and iOS show a context menu or callout on long press.
  const onContextMenu = (event: Event) => {
    if (tabFrom(event.target)) event.preventDefault();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const button = tabFrom(event.target);
    if (!button) return;
    if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
      event.preventDefault();
      trigger(button, true);
    }
  };

  const onOutside = (event: PointerEvent) => {
    if (menu && !menu.contains(event.target as Node) && !menuOwner?.contains(event.target as Node)) closeMenu();
  };
  const onDismiss = () => closeMenu();

  for (const button of bar.querySelectorAll<HTMLButtonElement>('.pulse-h5-tab')) {
    button.setAttribute('aria-description', copy().hint);
    if (button.dataset.h5Tab === 'chat' || button.dataset.h5Tab === 'cards') button.setAttribute('aria-haspopup', 'menu');
  }
  bar.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('pointermove', onPointerMove, { passive: true });
  window.addEventListener('pointerup', onPointerEnd);
  window.addEventListener('pointercancel', onPointerEnd);
  bar.addEventListener('click', onClickCapture, true);
  bar.addEventListener('contextmenu', onContextMenu);
  bar.addEventListener('keydown', onKeyDown);
  document.addEventListener('pointerdown', onOutside, true);
  window.addEventListener('resize', onDismiss);
  window.addEventListener('pulse-h5-tab-change', onDismiss);

  return () => {
    disposed = true;
    cancelPress();
    closeMenu();
    window.clearTimeout(swallowTimer);
    window.cancelAnimationFrame(pendingFrame);
    bar.removeEventListener('pointerdown', onPointerDown);
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerEnd);
    window.removeEventListener('pointercancel', onPointerEnd);
    bar.removeEventListener('click', onClickCapture, true);
    bar.removeEventListener('contextmenu', onContextMenu);
    bar.removeEventListener('keydown', onKeyDown);
    document.removeEventListener('pointerdown', onOutside, true);
    window.removeEventListener('resize', onDismiss);
    window.removeEventListener('pulse-h5-tab-change', onDismiss);
  };
}
