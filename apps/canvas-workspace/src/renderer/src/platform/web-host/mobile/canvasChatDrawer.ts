import { H5_EXIT_GLOBAL_CHAT_EVENT, H5_SELECT_WORKSPACE_EVENT } from '../types';
import { h5Copy } from './h5Copy';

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
  options?: {
    onClose: () => void;
    workspaceName: () => string;
    askNode: (nodeId: string) => void;
  },
): CanvasChatDrawerController {
  let mode: CanvasChatDrawerMode | null = null;
  let handleEl: HTMLDivElement | null = null;
  let dragStartY: number | null = null;

  const syncHandleLabel = () => {
    const copy = h5Copy();
    const title = handleEl?.querySelector('.pulse-h5-canvas-chat-handle__title');
    if (title && options) title.textContent = options.workspaceName();
    const toggleBtn = handleEl?.querySelector<HTMLButtonElement>('[data-h5-canvas-chat="toggle"]');
    if (toggleBtn) {
      toggleBtn.textContent = mode === 'full' ? copy.halfScreen : copy.expandFull;
      toggleBtn.setAttribute('aria-label', mode === 'full' ? copy.switchToHalf : copy.expandToFull);
    }
    const keyboardBtn = handleEl?.querySelector<HTMLButtonElement>('[data-h5-canvas-chat="keyboard"]');
    if (keyboardBtn) keyboardBtn.textContent = copy.hideKeyboard;
    const closeBtn = handleEl?.querySelector<HTMLButtonElement>('[data-h5-canvas-chat="close"]');
    if (closeBtn) closeBtn.setAttribute('aria-label', copy.closeChat);
  };

  const ensureHandle = (dock: HTMLElement) => {
    if (handleEl && handleEl.isConnected && handleEl.parentElement === dock) {
      syncHandleLabel();
      return;
    }
    handleEl?.remove();
    const copy = h5Copy();
    const bar = document.createElement('div');
    bar.className = HANDLE_CLASS;

    const grip = document.createElement('div');
    grip.className = 'pulse-h5-canvas-chat-handle__grip';
    grip.setAttribute('aria-hidden', 'true');

    const row = document.createElement('div');
    row.className = 'pulse-h5-canvas-chat-handle__row';

    const title = document.createElement('span');
    title.className = 'pulse-h5-canvas-chat-handle__title';
    title.textContent = 'Pulse Agent';

    const actions = document.createElement('div');
    actions.className = 'pulse-h5-canvas-chat-handle__actions';

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'pulse-h5-canvas-chat-handle__btn';
    toggleBtn.dataset.h5CanvasChat = 'toggle';
    toggleBtn.textContent = copy.expandFull;
    toggleBtn.addEventListener('click', () => {
      if (!mode) return;
      open(mode === 'full' ? 'half' : 'full');
    });

    const dismissKeyboard = () => {
      const active = document.activeElement;
      if (active instanceof HTMLElement && dock.contains(active)) active.blur();
    };
    const keyboard = document.createElement('button');
    keyboard.type = 'button';
    keyboard.className = 'pulse-h5-canvas-chat-handle__btn';
    keyboard.dataset.h5CanvasChat = 'keyboard';
    keyboard.textContent = copy.hideKeyboard;
    keyboard.addEventListener('click', dismissKeyboard);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'pulse-h5-canvas-chat-handle__btn';
    closeBtn.dataset.h5CanvasChat = 'close';
    closeBtn.setAttribute('aria-label', copy.closeChat);
    closeBtn.textContent = '✕';
    closeBtn.addEventListener('click', () => {
      dismissKeyboard();
      close();
    });
    actions.append(toggleBtn, keyboard, closeBtn);
    row.append(title, actions);
    bar.append(grip, row);

    let dragDelta = 0;
    bar.addEventListener(
      'touchstart',
      (event) => {
        if ((event.target as Element | null)?.closest('button')) return;
        dragStartY = event.touches[0]?.clientY ?? null;
        dragDelta = 0;
        if (dragStartY !== null) {
          dock.style.transition = 'none';
        }
      },
      { passive: true },
    );
    bar.addEventListener(
      'touchmove',
      (event) => {
        if (dragStartY === null || event.touches.length !== 1) return;
        dragDelta = event.touches[0].clientY - dragStartY;
        const clamped = mode === 'full' ? Math.max(0, dragDelta) : Math.max(-140, dragDelta);
        dock.style.transform = `translate3d(0, ${clamped}px, 0)`;
      },
      { passive: true },
    );
    const finishDrag = (endY: number) => {
      if (dragStartY === null) return;
      const dy = endY - dragStartY;
      dragStartY = null;
      dragDelta = 0;
      dock.style.transition = '';
      dock.style.transform = '';
      if (document.documentElement.dataset.pulseH5Keyboard === 'true') {
        if (dy > 44) dismissKeyboard();
        return;
      }
      if (dy < -36 && mode === 'half') {
        open('full');
      } else if (dy > 44) {
        if (mode === 'full') open('half');
        else close();
      }
    };
    bar.addEventListener(
      'touchend',
      (event) => {
        finishDrag(event.changedTouches[0]?.clientY ?? dragStartY ?? 0);
      },
      { passive: true },
    );
    bar.addEventListener(
      'touchcancel',
      () => {
        finishDrag(dragStartY ?? 0);
      },
      { passive: true },
    );

    dock.prepend(bar);
    handleEl = bar;
    syncHandleLabel();
  };

  const findDock = () => document.querySelector<HTMLElement>('.right-dock');

  const activateDockChat = () => {
    window.dispatchEvent(new CustomEvent(H5_EXIT_GLOBAL_CHAT_EVENT, { detail: { keepDockOpen: true } }));
    const dock = findDock();
    if (!dock) {
      const wsId = getActiveWorkspaceId();
      if (wsId) window.dispatchEvent(new CustomEvent(H5_SELECT_WORKSPACE_EVENT, { detail: { id: wsId } }));
      return findDock();
    }
    return dock;
  };

  let pendingDock: MutationObserver | undefined;
  let pendingOpen: number | undefined;

  const open = (nextMode: CanvasChatDrawerMode = 'half') => {
    pendingDock?.disconnect();
    mode = nextMode;
    document.documentElement.dataset.pulseH5CanvasChat = nextMode;
    const dock = activateDockChat();
    if (dock) {
      ensureHandle(dock);
    } else {
      pendingDock = new MutationObserver(() => {
        const mounted = findDock();
        if (!mounted) return;
        pendingDock?.disconnect();
        activateDockChat();
        ensureHandle(mounted);
      });
      pendingDock.observe(document.body, { childList: true, subtree: true });
    }
  };

  const close = () => {
    pendingDock?.disconnect();
    if (pendingOpen !== undefined) window.cancelAnimationFrame(pendingOpen);
    options?.onClose();
    mode = null;
    delete document.documentElement.dataset.pulseH5CanvasChat;
  };

  const scheduleOpen = () => {
    if (pendingOpen !== undefined) window.cancelAnimationFrame(pendingOpen);
    pendingOpen = window.requestAnimationFrame(() => {
      pendingOpen = undefined;
      if (isCanvasTabActive() && window.innerWidth <= 768) {
        open(mode ?? 'half');
      }
    });
  };

  // Capture phase ensures `.node-add-to-chat` clicks open the drawer even though
  // AddToChatButton's React handler calls `e.stopPropagation()`.
  const onCaptureClick = (event: MouseEvent) => {
    if (!isCanvasTabActive() || window.innerWidth > 768) return;
    const button = (event.target as Element | null)?.closest('.node-add-to-chat');
    if (!button) return;
    const nodeId = button.closest<HTMLElement>('.canvas-node[data-node-id]')?.dataset.nodeId;
    if (!nodeId || !options) return scheduleOpen();
    event.stopPropagation();
    options.askNode(nodeId);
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
  const icon = document.createElement('img');
  icon.src = '/icon.png';
  icon.width = 24;
  icon.height = 24;
  icon.alt = '';
  icon.draggable = false;
  triggerBtn.append(icon);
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
