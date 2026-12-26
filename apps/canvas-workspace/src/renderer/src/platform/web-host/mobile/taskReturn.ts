import { pauseTaskMention } from './nodeMention';
import { isEnglishUi } from './h5Copy';
import type { MobileTab } from '../mobileChatUx';
import type { DutyChatTarget } from './dutyCenterTypes';

export type PageSession = { workspaceId: string; sessionId: string };
type Source = { tab: MobileTab; scope: 'workspace' | 'global'; project: string };

export function createTaskReturn(
  host: HTMLElement,
  source: () => Source,
  restore: (source: Source, session?: PageSession) => void,
  reopen: (mode: 'half' | 'full') => void,
) {
  const header = host.querySelector<HTMLElement>('[data-h5-chat-topbar]')!;
  const reader = host.querySelector<HTMLElement>('[data-h5-reader-body]')!;
  const cards = host.querySelector<HTMLElement>('.pulse-h5-card-scroll')!;
  const back = document.createElement('button');
  back.type = 'button';
  back.className = 'pulse-h5-return';
  back.hidden = true;
  header.prepend(back);
  const compactBack = document.createElement('button');
  compactBack.type = 'button';
  compactBack.className = 'pulse-h5-context-pill pulse-h5-keyboard-back';
  compactBack.textContent = isEnglishUi() ? '‹ Back' : '‹ 返回';
  header.prepend(compactBack);
  let page: PageSession | undefined;
  let target: (DutyChatTarget & PageSession) | undefined;
  let resume: (() => void) | undefined;
  let originTab: MobileTab | undefined;
  let restoreFrame = 0;
  let mention: ReturnType<typeof pauseTaskMention>;
  let pendingScroll: (PageSession & { top: number }) | undefined;

  function restoreThread(selector: string, top: number) {
    restoreFrame = window.requestAnimationFrame(() => {
      const thread = document.querySelector<HTMLElement>(selector);
      if (thread && window.innerWidth <= 768) thread.scrollTop = top;
    });
  }

  const resolved = (event: Event) => {
    if (target || source().tab !== 'chat' || source().scope !== 'global') return;
    page = (event as CustomEvent<PageSession>).detail;
    window.cancelAnimationFrame(restoreFrame);
    if (pendingScroll?.workspaceId === page.workspaceId && pendingScroll.sessionId === page.sessionId) {
      restoreThread('.chat-page-body .chat-messages', pendingScroll.top);
      pendingScroll = undefined;
    }
  };
  window.addEventListener('pulse-h5-session-resolved', resolved);

  function clear() {
    window.cancelAnimationFrame(restoreFrame);
    mention?.dispose();
    mention = undefined;
    pendingScroll = undefined;
    target = undefined;
    resume = undefined;
    originTab = undefined;
    back.hidden = true;
    host.classList.remove('is-task');
  }

  function resumeSource() {
    const action = resume;
    // Keep the dock reference paused through switchTab and its close callbacks.
    mention = undefined;
    clear();
    action?.();
  }
  back.onclick = resumeSource;
  compactBack.onclick = resumeSource;

  function currentPage() {
    const current = document.querySelector<HTMLElement>('[data-chat-surface="page"]')?.dataset;
    if (!current) return page;
    if (!current.chatStore || !current.chatSession) return;
    return { workspaceId: current.chatStore, sessionId: current.chatSession };
  }

  function begin(next: DutyChatTarget & PageSession) {
    target = next;
    if (resume) return;
    window.cancelAnimationFrame(restoreFrame);
    pendingScroll = undefined;
    const origin = source();
    originTab = origin.tab;
    const pageChat = origin.tab === 'chat' && origin.scope === 'global';
    const originalPage = pageChat ? currentPage() : undefined;
    const surface = pageChat ? '.chat-page-body' : '.right-dock .chat-panel';
    const threadSelector = surface + ' .chat-messages';
    const threadTop = document.querySelector<HTMLElement>(threadSelector)?.scrollTop;
    const chatTitle = header.querySelector('[data-h5-chat-title]')?.textContent;
    const scopeLabel = header.querySelector('[data-h5-chat-scope-label]')?.textContent;
    const mode = document.documentElement.dataset.pulseH5CanvasChat;
    const reading = reader.parentElement?.classList.contains('is-open');
    const readerTop = reader.scrollTop;
    const cardsTop = cards.scrollTop;
    const edit = reader.querySelector<HTMLInputElement>('#pulse-h5-edit-title');
    const paused = pauseTaskMention();
    mention = paused;
    const en = isEnglishUi();
    compactBack.textContent = en ? '‹ Back' : '‹ 返回';
    const label = reading
      ? edit
        ? en ? 'Resume editing' : '继续编辑'
        : en ? 'Back to reader' : '返回阅读'
      : origin.tab === 'cards'
        ? en ? 'Back to cards' : '返回卡片'
        : origin.tab === 'canvas'
          ? en ? 'Back to canvas' : '返回画布'
          : en ? 'Back to chat' : '返回原对话';
    const title = edit?.value || reader.querySelector('.pulse-h5-reader-title')?.textContent;
    const sourceLabel = document.createElement('span');
    sourceLabel.textContent = reading && title ? title : origin.tab === 'chat'
      ? chatTitle || scopeLabel || (pageChat ? 'Pulse Agent' : origin.project) : origin.project;
    back.replaceChildren(`‹ ${label}`, sourceLabel);
    const backLabel = en ? `${label}, ${sourceLabel.textContent}` : `${label}，${sourceLabel.textContent}`;
    compactBack.setAttribute('aria-label', backLabel);
    back.setAttribute('aria-label', backLabel);
    back.hidden = false;
    host.classList.add('is-task');
    resume = () => {
      if (originalPage && threadTop !== undefined) pendingScroll = { ...originalPage, top: threadTop };
      restore(origin, originalPage);
      paused?.resume();
      if (origin.tab === 'chat' && !pageChat && threadTop !== undefined) {
        restoreThread(threadSelector, threadTop);
      }
      if (origin.tab === 'cards') {
        cards.scrollTop = cardsTop;
        reader.scrollTop = readerTop;
      }
      if (origin.tab === 'canvas' && (mode === 'half' || mode === 'full')) {
        restoreFrame = window.requestAnimationFrame(() => {
          if (source().tab !== 'canvas' || window.innerWidth > 768) return;
          reopen(mode);
          if (threadTop !== undefined) restoreThread(threadSelector, threadTop);
        });
      }
    };
  }

  return {
    begin, clear, resumeSource,
    restorePagePosition(session: PageSession, top: number) {
      pendingScroll = { ...session, top };
      const current = currentPage();
      if (current?.workspaceId === session.workspaceId && current.sessionId === session.sessionId) {
        restoreThread('.chat-page-body .chat-messages', top);
      }
    },
    lastPage: () => page,
    target: () => target,
    returnToTab(tab: MobileTab) {
      if (tab === originTab) back.click();
    },
    destroy() {
      clear();
      window.removeEventListener('pulse-h5-session-resolved', resolved);
    },
  };
}
