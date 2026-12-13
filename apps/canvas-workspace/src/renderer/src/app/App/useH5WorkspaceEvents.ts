import { useEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import type { ChatTarget } from '../../shared/chatTarget';
import {
  H5_CREATE_WORKSPACE_EVENT,
  H5_EXIT_GLOBAL_CHAT_EVENT,
  H5_FOCUS_NODE_EVENT,
  H5_JOIN_SHARED_EVENT,
  H5_OPEN_GLOBAL_CHAT_EVENT,
  H5_OPEN_SESSION_EVENT,
  H5_SELECT_WORKSPACE_EVENT,
  H5_WORKSPACE_CREATED_EVENT,
  type H5WorkspaceSelection,
} from '../../platform/web-host/types';

interface H5WorkspaceActions {
  create: (name: string) => string;
  select: (id: string) => void;
  openJoinShared?: () => void;
  enterChatTarget?: (target: ChatTarget) => void;
  collapseDock?: () => void;
  openDockChat?: () => void;
  activeWorkspaceId?: string;
  globalChatLabel?: string;
  exitGlobalChat?: () => void;
  focusNode?: (workspaceId: string, nodeId: string) => void;
  openSession?: (workspaceId: string, sessionId: string) => void;
}

/**
 * The H5 shell is plain DOM outside React, so it asks for a new, selected, or
 * joined workspace (or global Agent chat / canvas focus) through window events.
 * Only the Web build mounts that shell.
 */
export function useH5WorkspaceEvents(actions: H5WorkspaceActions): void {
  const latest = useRef(actions);
  latest.current = actions;

  useEffect(() => {
    if (typeof __PULSE_WEB_HOST__ === 'undefined' || !__PULSE_WEB_HOST__) return undefined;
    const onCreate = (event: Event) => {
      const name = (event as CustomEvent<{ name?: string }>).detail?.name ?? '';
      const id = latest.current.create(name);
      latest.current.select(id);
      window.dispatchEvent(new CustomEvent(H5_WORKSPACE_CREATED_EVENT, { detail: { id } }));
    };
    const onSelect = (event: Event) => {
      const request = (event as CustomEvent<H5WorkspaceSelection>).detail;
      if (!request?.id) return;
      if (request.confirmed === undefined) return latest.current.select(request.id);
      if (window.innerWidth > 768) return;
      flushSync(() => latest.current.select(request.id));
      request.confirmed = latest.current.activeWorkspaceId === request.id;
    };
    const openGlobal = () => {
      latest.current.collapseDock?.();
      latest.current.enterChatTarget?.({
        surface: 'page',
        scope: { kind: 'global' },
        scopeId: '__global_chat__',
        sessionId: null,
        composerId: 'page:__global_chat__',
        contextSnapshot: { label: latest.current.globalChatLabel ?? 'All workspaces' },
        executionPolicy: 'auto',
      });
    };
    const onJoin = () => latest.current.openJoinShared?.();
    let pageSession: { workspaceId: string; sessionId: string } | undefined;
    const onOpenGlobalChat = () => {
      pageSession = undefined;
      openGlobal();
    };
    const onOpenSession = (event: Event) => {
      const detail = (event as CustomEvent<{ workspaceId?: string; sessionId?: string }>).detail;
      if (detail?.workspaceId && detail?.sessionId) {
        pageSession = { workspaceId: detail.workspaceId, sessionId: detail.sessionId };
        latest.current.openSession?.(detail.workspaceId, detail.sessionId);
      }
    };
    const onExitGlobalChat = (event: Event) => {
      pageSession = undefined;
      const keepDockOpen = Boolean((event as CustomEvent<{ keepDockOpen?: boolean }>).detail?.keepDockOpen);
      if (keepDockOpen) {
        latest.current.openDockChat?.();
      } else {
        latest.current.collapseDock?.();
      }
      latest.current.exitGlobalChat?.();
    };
    const onFocusNode = (event: Event) => {
      const detail = (event as CustomEvent<{ workspaceId?: string; nodeId?: string }>).detail;
      if (detail?.workspaceId && detail?.nodeId) {
        latest.current.focusNode?.(detail.workspaceId, detail.nodeId);
      }
    };
    const syncMobileChatSurface = () => {
      if (document.documentElement.dataset.pulseH5Tab !== 'chat') return;
      if (pageSession && document.documentElement.dataset.pulseH5Global === 'true') {
        latest.current.openSession?.(pageSession.workspaceId, pageSession.sessionId);
      } else if (document.documentElement.dataset.pulseH5Global === 'true') {
        openGlobal();
      } else {
        latest.current.exitGlobalChat?.();
        latest.current.openDockChat?.();
      }
    };
    let wasMobile = window.innerWidth <= 768;
    const onViewportChange = () => {
      const isMobile = window.innerWidth <= 768;
      const enteredMobile = isMobile && !wasMobile;
      wasMobile = isMobile;
      if (enteredMobile) syncMobileChatSurface();
    };
    window.addEventListener(H5_CREATE_WORKSPACE_EVENT, onCreate);
    window.addEventListener(H5_SELECT_WORKSPACE_EVENT, onSelect);
    window.addEventListener(H5_JOIN_SHARED_EVENT, onJoin);
    window.addEventListener(H5_OPEN_GLOBAL_CHAT_EVENT, onOpenGlobalChat);
    window.addEventListener(H5_OPEN_SESSION_EVENT, onOpenSession);
    window.addEventListener(H5_EXIT_GLOBAL_CHAT_EVENT, onExitGlobalChat);
    window.addEventListener(H5_FOCUS_NODE_EVENT, onFocusNode);
    const mobileQuery = typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 768px)') : null;
    mobileQuery?.addEventListener?.('change', onViewportChange);
    window.addEventListener('resize', onViewportChange);
    if (wasMobile) syncMobileChatSurface();
    return () => {
      window.removeEventListener(H5_CREATE_WORKSPACE_EVENT, onCreate);
      window.removeEventListener(H5_SELECT_WORKSPACE_EVENT, onSelect);
      window.removeEventListener(H5_JOIN_SHARED_EVENT, onJoin);
      window.removeEventListener(H5_OPEN_GLOBAL_CHAT_EVENT, onOpenGlobalChat);
      window.removeEventListener(H5_OPEN_SESSION_EVENT, onOpenSession);
      window.removeEventListener(H5_EXIT_GLOBAL_CHAT_EVENT, onExitGlobalChat);
      window.removeEventListener(H5_FOCUS_NODE_EVENT, onFocusNode);
      mobileQuery?.removeEventListener?.('change', onViewportChange);
      window.removeEventListener('resize', onViewportChange);
    };
  }, []);

  // After switching workspaces on H5 Chat tab, DockStore.setActiveWorkspace may
  // restore a workspace's persisted terminal/browser tab. Force the chat pane back.
  useEffect(() => {
    if (typeof __PULSE_WEB_HOST__ === 'undefined' || !__PULSE_WEB_HOST__) return;
    if (window.innerWidth > 768) return;
    if (
      document.documentElement.dataset.pulseH5Tab === 'chat' &&
      document.documentElement.dataset.pulseH5Global !== 'true'
    ) {
      latest.current.openDockChat?.();
    }
  }, [actions.activeWorkspaceId]);
}
