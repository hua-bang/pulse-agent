import { H5_EXIT_GLOBAL_CHAT_EVENT, H5_SELECT_WORKSPACE_EVENT } from '../types';

export type CanvasChatDrawerMode = 'half' | 'full';

export interface CanvasChatDrawerController {
  open: (mode?: CanvasChatDrawerMode) => void;
  close: () => void;
  ensureDockChatOpen: () => void;
  isOpen: () => boolean;
  destroy: () => void;
}

const HANDLE_CLASS = 'pulse-h5-canvas-chat-handle';

/**
 * Manages the H5 Canvas half-screen / expandable Pulse Agent drawer by reusing
 * the existing `.right-dock` chat pane without navigating away from the canvas.
 */
export function createCanvasChatDrawer(
  getActiveWorkspaceId: () => string | null,
  isCanvasTabActive: () => boolean,
): CanvasChatDrawerController {
  let mode: CanvasChatDrawerMode | null = null;
  let handleEl: HTMLDivElement | null = null;
  let dragStartY: number | null = null;

  const syncHandleLabel = () => {
    const toggleBtn = handleEl?.querySelector<HTMLButtonElement>('[data-h5-canvas-chat="toggle"]');
    if (toggleBtn) {
      toggleBtn.textContent = mode === 'full' ? '半屏' : '展开';
      toggleBtn.setAttribute('aria-label', mode === 'full' ? '切回半屏' : '展开全屏');
    }
  };

  const ensureHandle = (dock: HTMLElement) => {
    if (handleEl && handleEl.isConnected && handleEl.parentElement === dock) {
      syncHandleLabel();
      return;
    }
    handleEl?.remove();
    const bar = document.createElement('div');
    bar.className = HANDLE_CLASS;
    bar.innerHTML = [
      '<div class="pulse-h5-canvas-chat-handle__grip" aria-hidden="true"></div>',
      '<div class="pulse-h5-canvas-chat-handle__row">',
      '  <span class="pulse-h5-canvas-chat-handle__title">Pulse Agent</span>',
      '  <div class="pulse-h5-canvas-chat-handle__actions">',
      '    <button type="button" class="pulse-h5-canvas-chat-handle__btn" data-h5-canvas-chat="toggle">展开</button>',
      '    <button type="button" class="pulse-h5-canvas-chat-handle__btn" data-h5-canvas-chat="close" aria-label="收起对话">✕</button>',
      '  </div>',
      '</div>',
    ].join('');

    bar.querySelector('[data-h5-canvas-chat="toggle"]')?.addEventListener('click', () => {
      if (!mode) return;
      open(mode === 'full' ? 'half' : 'full');
    });
    bar.querySelector('[data-h5-canvas-chat="close"]')?.addEventListener('click', () => {
      close();
    });

    bar.addEventListener(
      'touchstart',
      (event) => {
        if ((event.target as Element | null)?.closest('button')) return;
        dragStartY = event.touches[0]?.clientY ?? null;
      },
      { passive: true },
    );
    bar.addEventListener(
      'touchend',
      (event) => {
        if (dragStartY === null) return;
        const endY = event.changedTouches[0]?.clientY ?? dragStartY;
        const dy = endY - dragStartY;
        dragStartY = null;
        if (dy < -36 && mode === 'half') {
          open('full');
        } else if (dy > 44) {
          if (mode === 'full') open('half');
          else close();
        }
      },
      { passive: true },
    );

    dock.prepend(bar);
    handleEl = bar;
    syncHandleLabel();
  };

  const activateDockChat = () => {
    window.dispatchEvent(new CustomEvent(H5_EXIT_GLOBAL_CHAT_EVENT, { detail: { keepDockOpen: true } }));
    const dock = document.querySelector<HTMLElement>('.right-dock');
    if (!dock) {
      const wsId = getActiveWorkspaceId();
      if (wsId) window.dispatchEvent(new CustomEvent(H5_SELECT_WORKSPACE_EVENT, { detail: { id: wsId } }));
      return null;
    }
    if (dock.dataset.expanded !== 'true') {
      document.querySelector<HTMLButtonElement>('.chat-floating-button')?.click();
    }
    if (!dock.querySelector('.right-dock__pane--chat.right-dock__pane--active')) {
      dock.querySelector<HTMLButtonElement>('.right-dock__tab--chat')?.click();
    }
    return dock;
  };

  const open = (nextMode: CanvasChatDrawerMode = 'half') => {
    mode = nextMode;
    document.documentElement.dataset.pulseH5CanvasChat = nextMode;
    const dock = activateDockChat();
    if (dock) {
      ensureHandle(dock);
    } else {
      window.setTimeout(() => {
        if (!mode) return;
        const retryDock = activateDockChat();
        if (retryDock) ensureHandle(retryDock);
      }, 120);
    }
  };

  const close = () => {
    mode = null;
    delete document.documentElement.dataset.pulseH5CanvasChat;
  };

  const scheduleOpen = () => {
    window.setTimeout(() => {
      if (isCanvasTabActive() && window.innerWidth <= 768) {
        open(mode ?? 'half');
      }
    }, 60);
  };

  // Capture phase ensures `.node-add-to-chat` clicks open the drawer even though
  // AddToChatButton's React handler calls `e.stopPropagation()`.
  const onCaptureClick = (event: MouseEvent) => {
    if (!isCanvasTabActive() || window.innerWidth > 768) return;
    if ((event.target as Element | null)?.closest('.node-add-to-chat')) {
      scheduleOpen();
    }
  };

  const onNodeAskSubmit = (event: Event) => {
    if (!isCanvasTabActive() || window.innerWidth > 768) return;
    if ((event.target as Element | null)?.matches('form.node-ask-bar')) {
      scheduleOpen();
    }
  };

  document.addEventListener('click', onCaptureClick, true);
  document.addEventListener('submit', onNodeAskSubmit);

  const triggerBtn = document.createElement('button');
  triggerBtn.type = 'button';
  triggerBtn.className = 'pulse-h5-canvas-agent-trigger';
  triggerBtn.dataset.h5Action = 'open-canvas-agent';
  triggerBtn.setAttribute('aria-label', '唤起 Pulse Agent');
  triggerBtn.innerHTML = [
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">',
    '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z"/>',
    '</svg>',
    '<span>Pulse Agent</span>',
  ].join('');
  triggerBtn.addEventListener('click', () => {
    open('half');
  });
  document.body.appendChild(triggerBtn);

  const destroy = () => {
    document.removeEventListener('click', onCaptureClick, true);
    document.removeEventListener('submit', onNodeAskSubmit);
    close();
    handleEl?.remove();
    handleEl = null;
    triggerBtn.remove();
  };

  return {
    open,
    close,
    ensureDockChatOpen: () => {
      activateDockChat();
    },
    isOpen: () => mode !== null,
    destroy,
  };
}
