import type { CardFilter } from '../../mobileCardsRender';
import type { DutyChatTarget } from '../dutyCenterTypes';
import type { H5UrlState } from '../h5UrlState';
import type { PageSession } from '../taskReturn';

export interface Visit extends Required<H5UrlState> {
  page?: PageSession;
  task?: DutyChatTarget & PageSession;
  reader?: string;
  filter: CardFilter;
  search: string;
  cardsTop?: number;
  readerTop?: number;
  threadTop?: number;
}

type Entry = { visit: Visit; layer?: string };

interface Options {
  host: HTMLElement;
  read: () => Visit;
  restore: (visit: Visit) => void;
  closeCanvasChat: () => void;
  openCanvasChat: (mode: 'half' | 'full') => void;
  openToday: () => void;
  cancelSwitch: () => void;
}

const animated =
  '#pulse-h5-drawer-backdrop, #pulse-h5-sheet-backdrop, #pulse-h5-node-sheet-backdrop';
const sheets =
  '#pulse-h5-device-switcher-sheet, #pulse-h5-bind-primary-sheet, #pulse-web-model-modal';

function samePage(a?: PageSession, b?: PageSession) {
  return a?.workspaceId === b?.workspaceId && a?.sessionId === b?.sessionId;
}

/** Only opaque indices go into browser history. Conversation data stays in this mount. */
export function bindH5History(options: Options) {
  const { host } = options;
  const today = host.querySelector<HTMLElement>('[data-h5-view="duty"]');
  const dialog = host.querySelector<HTMLDialogElement>('.pulse-h5-switch')!;
  const root = document.documentElement;
  const enabled = () => root.dataset.pulseWeb === 'true' && window.innerWidth <= 768;
  const owner = Date.now();
  const exiting = new WeakSet<Element>();
  const entries: Entry[] = [];
  let index = -1;
  let restoring = false;
  let closing = false;
  let pending: Visit | undefined;
  let frame = 0;

  function write(entry: Entry, replace = false) {
    const next = replace && index >= 0 ? index : index + 1;
    const state = { ...history.state, pulseH5: { owner, index: next } };
    try {
      if (next === index || !entries.length) history.replaceState(state, '');
      else history.pushState(state, '');
    } catch {
      // A browser may throttle history writes. Keep in-app navigation usable.
      return;
    }
    if (next > index) entries.length = next;
    entries[next] = entry;
    index = next;
  }

  function remember() {
    const visit = entries[index]?.visit;
    if (!visit || pending || restoring || closing || !enabled()) return;
    const live = options.read();
    visit.search = live.search;
    visit.filter = live.filter;
    if (visit.tab === 'cards') {
      visit.cardsTop = host.querySelector<HTMLElement>('.pulse-h5-card-scroll')?.scrollTop;
      visit.readerTop = host.querySelector<HTMLElement>('[data-h5-reader-body]')?.scrollTop;
    }
    if (visit.tab === 'chat') {
      const surface = visit.chatScope === 'global' ? '.chat-page-body' : '.right-dock .chat-panel';
      visit.threadTop = document.querySelector<HTMLElement>(surface + ' .chat-messages')?.scrollTop;
    }
  }

  function resolved(event: Event) {
    const visit = entries[index]?.visit;
    if (
      !visit ||
      pending ||
      closing ||
      !enabled() ||
      visit.tab !== 'chat' ||
      visit.chatScope !== 'global'
    )
      return;
    const page = (event as CustomEvent<PageSession>).detail;
    if (visit.task && !samePage(visit.task, page)) return;
    visit.page = page;
  }

  function record(page?: PageSession, replace = false) {
    if (!enabled() || restoring || pending || closing) return;
    const visit = options.read();
    visit.page = page;
    const current = entries[index];
    if (!current) return write({ visit });
    const prior = current.visit;
    const same =
      prior.tab === visit.tab &&
      prior.chatScope === visit.chatScope &&
      prior.workspaceId === visit.workspaceId &&
      prior.reader === visit.reader &&
      samePage(prior.page, visit.page) &&
      Boolean(prior.task) === Boolean(visit.task);
    if (same && !replace) return;
    // Replace a provisional entry when the first workspace manifest arrives.
    if (replace && !prior.workspaceId) {
      for (const entry of entries) entry.visit.workspaceId ||= visit.workspaceId;
      Object.assign(prior, visit, { page: page ?? prior.page });
      return;
    }
    write({ visit }, replace || Boolean(current.layer || prior.task));
  }

  let closingTimer: number | null = null;

  function consume() {
    if (!enabled() || restoring || closing || index <= 0) return;
    closing = true;
    if (closingTimer !== null) window.clearTimeout(closingTimer);
    closingTimer = window.setTimeout(() => {
      closingTimer = null;
      closing = false;
    }, 400);
    history.back();
  }

  function topReactOverlay(): HTMLElement | undefined {
    const selectors = [
      '[data-h5-devices-sheet]',
      '[data-h5-new-session-modal]',
      '[data-h5-search-modal]',
    ];
    for (const sel of selectors) {
      const el = host.querySelector<HTMLElement>(sel);
      if (el) return el;
    }
    return undefined;
  }

  function topLayer() {
    if (dialog.open) return dialog;
    const active = Array.from(document.body.children)
      .reverse()
      .find((child) => child.matches(sheets) || (child.matches(animated) && !exiting.has(child)));
    if (active instanceof HTMLElement) return active;
    if (today && !today.hidden) return today;
    const reactOverlay = topReactOverlay();
    if (reactOverlay) return reactOverlay;
    return undefined;
  }

  let workerLayer: 'overview' | 'detail' | 'terminal' | null = null;

  function onWorkerLayer(event: Event) {
    const nextLayer = (
      event as CustomEvent<{ layer?: 'overview' | 'detail' | 'terminal' | 'closed' }>
    ).detail?.layer;
    workerLayer =
      nextLayer === 'overview' || nextLayer === 'detail' || nextLayer === 'terminal'
        ? nextLayer
        : null;
    syncLayers();
  }

  function syncLayers() {
    if (!enabled() || closing || restoring || pending) return;
    const current = entries[index];
    if (!current) return;
    if (workerLayer === 'terminal') {
      if (current.layer === 'worker-terminal') return;
      remember();
      write(
        { visit: current.visit, layer: 'worker-terminal' },
        Boolean(current.layer && current.layer !== 'worker-detail'),
      );
      return;
    }
    if (workerLayer === 'detail') {
      if (current.layer === 'worker-detail') return;
      if (current.layer === 'worker-terminal') return consume();
      remember();
      write(
        { visit: current.visit, layer: 'worker-detail' },
        Boolean(current.layer && current.layer !== 'worker-overview'),
      );
      return;
    }
    if (workerLayer === 'overview') {
      if (current.layer === 'worker-overview') return;
      if (current.layer === 'worker-detail' || current.layer === 'worker-terminal') {
        return consume();
      }
      remember();
      write({ visit: current.visit, layer: 'worker-overview' }, Boolean(current.layer));
      return;
    }
    if (root.dataset.pulseMobileTerminal === 'true') {
      if (current.layer === 'mobile-terminal') return;
      remember();
      write({ visit: current.visit, layer: 'mobile-terminal' }, Boolean(current.layer));
      return;
    }
    const top = topLayer();
    const layer =
      top === dialog
        ? 'switch'
        : top === today && today
          ? 'today'
          : top?.matches('[data-h5-devices-sheet]')
            ? 'react-devices'
            : top?.matches('[data-h5-new-session-modal]')
              ? 'react-new-session'
              : top?.matches('[data-h5-search-modal]')
                ? 'react-search'
                : top?.id || root.dataset.pulseH5CanvasChat;
    if (current.layer === layer) return;
    if (!layer) return consume();
    remember();
    write({ visit: current.visit, layer }, Boolean(current.layer));
  }

  function dismiss() {
    if (workerLayer === 'terminal' || workerLayer === 'detail' || workerLayer === 'overview') {
      workerLayer = workerLayer === 'terminal' ? 'detail' : null;
      window.dispatchEvent(new CustomEvent('pulse-h5-worker-back'));
      return;
    }
    if (root.dataset.pulseMobileTerminal === 'true') {
      document
        .querySelector<HTMLButtonElement>(
          '[data-h5-worker-terminal] .orca-term__topbar .orca-term__circle-btn',
        )
        ?.click();
      return;
    }
    const top = topLayer();
    if (top === dialog) options.cancelSwitch();
    else if (top === today && today)
      today.querySelector<HTMLButtonElement>('[data-h5-action="close-today"]')?.click();
    else if (top?.matches('[data-h5-devices-sheet]'))
      top.querySelector<HTMLButtonElement>('[data-h5-devices-close]')?.click();
    else if (top?.matches('[data-h5-new-session-modal]'))
      top.querySelector<HTMLButtonElement>('[data-h5-new-close]')?.click();
    else if (top?.matches('[data-h5-search-modal]'))
      top.querySelector<HTMLButtonElement>('[data-h5-search-cancel]')?.click();
    else if (top) {
      const expanded = top.querySelector<HTMLButtonElement>(
        '[data-session-more][aria-expanded="true"]',
      );
      if (expanded) expanded.click();
      else top.click();
    } else if (root.dataset.pulseH5CanvasChat) options.closeCanvasChat();
  }

  function reopen(layer: string) {
    if (layer === 'worker-detail' && workerLayer === 'detail') return;
    if (layer === 'worker-overview' && workerLayer === 'overview') return;
    if (layer === 'today') options.openToday();
    else if (layer === 'half' || layer === 'full') options.openCanvasChat(layer);
    else if (layer === 'pulse-h5-drawer-backdrop') {
      host.querySelector<HTMLButtonElement>('[data-h5-action="open-drawer"]')?.click();
    } else consume();
  }

  function apply(visit: Visit) {
    restoring = true;
    try {
      options.restore(visit);
    } finally {
      restoring = false;
    }
    window.cancelAnimationFrame(frame);
    frame = window.requestAnimationFrame(() => {
      if (visit !== entries[index]?.visit) return;
      if (visit.cardsTop !== undefined)
        host.querySelector<HTMLElement>('.pulse-h5-card-scroll')!.scrollTop = visit.cardsTop;
      if (visit.readerTop !== undefined)
        host.querySelector<HTMLElement>('[data-h5-reader-body]')!.scrollTop = visit.readerTop;
      if (visit.chatScope === 'workspace' && visit.threadTop !== undefined) {
        const thread = document.querySelector<HTMLElement>(
          '.right-dock .chat-panel .chat-messages',
        );
        if (thread) thread.scrollTop = visit.threadTop;
      }
    });
  }

  function pop(event: PopStateEvent) {
    const wasClosing = closing;
    closing = false;
    if (closingTimer !== null) {
      window.clearTimeout(closingTimer);
      closingTimer = null;
    }
    const marker = event.state?.pulseH5;
    if (!enabled() || marker?.owner !== owner || !entries[marker.index]) return;
    const old = entries[index];
    const next = entries[marker.index];
    index = marker.index;
    if (wasClosing) {
      syncLayers();
      return;
    }
    if (pending) {
      pending = undefined;
      options.cancelSwitch();
    }
    if (old?.layer) dismiss();
    if (old?.visit !== next.visit) apply(next.visit);
    if (next.layer) reopen(next.layer);
  }

  const observer = new MutationObserver((records) => {
    for (const record of records) {
      // Animated panels remain in the DOM during exit. A newly inserted
      // panel is already interactive before its first animation frame.
      if (record.attributeName === 'class' && record.target instanceof HTMLElement) {
        if (record.target.classList.contains('is-open')) exiting.delete(record.target);
        else exiting.add(record.target);
      }
      for (const node of record.addedNodes) {
        if (node instanceof HTMLElement && node.matches(animated)) {
          observer.observe(node, { attributeFilter: ['class'] });
        }
      }
    }
    if (pending && !dialog.open) {
      pending = undefined;
      record(options.read().page, true);
      apply(entries[index].visit);
    }
    syncLayers();
  });
  observer.observe(document.body, { childList: true });
  observer.observe(root, {
    attributeFilter: ['data-pulse-h5-canvas-chat', 'data-pulse-mobile-terminal'],
  });
  observer.observe(dialog, { attributeFilter: ['open'] });
  if (today) observer.observe(today, { attributeFilter: ['hidden'] });
  const inboxView = host.querySelector<HTMLElement>('.pulse-h5-inbox-root');
  if (inboxView) observer.observe(inboxView, { childList: true, subtree: true });
  let scrollFrame = 0;
  function rememberOnScroll() {
    if (scrollFrame) return;
    scrollFrame = window.requestAnimationFrame(() => {
      scrollFrame = 0;
      remember();
    });
  }

  window.addEventListener('popstate', pop);
  window.addEventListener('pulse-h5-session-resolved', resolved);
  window.addEventListener('pulse-h5-worker-layer', onWorkerLayer);
  document.addEventListener('scroll', rememberOnScroll, { capture: true, passive: true });
  document.addEventListener('pointerdown', remember, { capture: true, passive: true });
  record();
  return {
    record,
    consume,
    defer(visit: Visit) {
      pending = visit;
    },
    commit(id: string) {
      if (!pending || pending.workspaceId !== id) return false;
      const visit = pending;
      pending = undefined;
      apply(visit);
      return true;
    },
    destroy() {
      observer.disconnect();
      window.cancelAnimationFrame(frame);
      if (scrollFrame) window.cancelAnimationFrame(scrollFrame);
      if (closingTimer !== null) window.clearTimeout(closingTimer);
      window.removeEventListener('popstate', pop);
      window.removeEventListener('pulse-h5-session-resolved', resolved);
      window.removeEventListener('pulse-h5-worker-layer', onWorkerLayer);
      document.removeEventListener('scroll', rememberOnScroll, true);
      document.removeEventListener('pointerdown', remember, true);
    },
  };
}
