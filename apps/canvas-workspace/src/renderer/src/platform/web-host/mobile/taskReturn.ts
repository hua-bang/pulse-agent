import type { MobileTab } from '../mobileChatUx';
import type { DutyChatTarget } from './dutyCenterTypes';

export type PageSession = { workspaceId: string; sessionId: string };
type Source = { tab: MobileTab; scope: 'workspace' | 'global' };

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
  back.className = 'pulse-h5-context-pill pulse-h5-return';
  back.hidden = true;
  header.prepend(back);
  let page: PageSession | undefined;
  let target: DutyChatTarget | undefined;
  let resume: (() => void) | undefined;
  let restoreFrame = 0;
  const resolved = (event: Event) => {
    page = (event as CustomEvent<PageSession>).detail;
  };
  window.addEventListener('pulse-h5-session-resolved', resolved);

  function clear() {
    window.cancelAnimationFrame(restoreFrame);
    target = undefined;
    resume = undefined;
    back.hidden = true;
    header.classList.remove('is-task');
  }

  back.onclick = () => {
    const action = resume;
    clear();
    action?.();
  };

  function begin(next: DutyChatTarget) {
    target = next;
    if (resume) return;
    const origin = source();
    const originalPage = origin.tab === 'chat' && origin.scope === 'global' ? page : undefined;
    const mode = document.documentElement.dataset.pulseH5CanvasChat;
    const reading = reader.parentElement?.classList.contains('is-open');
    const readerTop = reader.scrollTop;
    const cardsTop = cards.scrollTop;
    const label = origin.tab === 'cards' ? reading ? '阅读' : '卡片' : origin.tab === 'canvas' ? '画布' : '原对话';
    back.textContent = `‹ 返回${label}`;
    back.hidden = false;
    header.classList.add('is-task');
    resume = () => {
      restore(origin, originalPage);
      if (origin.tab === 'cards') {
        cards.scrollTop = cardsTop;
        reader.scrollTop = readerTop;
      }
      if (origin.tab === 'canvas' && (mode === 'half' || mode === 'full')) {
        restoreFrame = window.requestAnimationFrame(() => {
          if (source().tab === 'canvas' && window.innerWidth <= 768) reopen(mode);
        });
      }
    };
  }

  return {
    begin, clear, target: () => target,
    destroy() {
      clear();
      window.removeEventListener('pulse-h5-session-resolved', resolved);
    },
  };
}
