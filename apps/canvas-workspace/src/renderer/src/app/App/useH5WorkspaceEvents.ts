import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { ChatTarget } from '../../shared/chatTarget';
import { isMobileWebViewport } from '../../shared/canvasMotion';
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
  workspaceName?: (id: string) => string | undefined;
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
    // Only the latest navigation may publish a lazily loaded chat target.
    let navigationId = 0;
    const onCreate = (event: Event) => {
      navigationId++;
      const name = (event as CustomEvent<{ name?: string }>).detail?.name ?? '';
      const id = latest.current.create(name);
      latest.current.select(id);
      window.dispatchEvent(new CustomEvent(H5_WORKSPACE_CREATED_EVENT, { detail: { id } }));
    };
    const onSelect = (event: Event) => {
      const request = (event as CustomEvent<H5WorkspaceSelection>).detail;
      if (!request?.id) return;
      navigationId++;
      if (request.confirmed === undefined) return latest.current.select(request.id);
      if (window.innerWidth > 768) return;
      flushSync(() => latest.current.select(request.id));
      request.confirmed = latest.current.activeWorkspaceId === request.id;
    };
    const openGlobal = () => {
      navigationId++;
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
    const openPage = (storeId: string, sessionId: string) => {
      const ticket = ++navigationId;
      const current = () => ticket === navigationId && window.innerWidth <= 768;
      void import('../../modules/chat/session').then(({ createChatPageSessionTarget, scopeFromSessionStoreId }) => {
        if (!current()) return;
        const scope = scopeFromSessionStoreId(storeId === '__global__' ? '__global_chat__' : storeId);
        const label = scope.kind === 'global' ? latest.current.globalChatLabel : latest.current.workspaceName?.(storeId);
        latest.current.enterChatTarget?.(createChatPageSessionTarget(scope, sessionId, label ?? 'Pulse Agent'));
      }, () => {
        if (!current()) return;
        const detail = { workspaceId: storeId, sessionId };
        window.dispatchEvent(new CustomEvent('pulse-h5-session-failed', { detail }));
      });
    };
    const onOpenSession = (event: Event) => {
      const detail = (event as CustomEvent<{ workspaceId?: string; sessionId?: string }>).detail;
      if (detail?.workspaceId && detail?.sessionId) {
        pageSession = { workspaceId: detail.workspaceId, sessionId: detail.sessionId };
        openPage(detail.workspaceId, detail.sessionId);
      }
    };
    const onExitGlobalChat = (event: Event) => {
      navigationId++;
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
        navigationId++;
        latest.current.focusNode?.(detail.workspaceId, detail.nodeId);
      }
    };
    const syncMobileChatSurface = () => {
      if (document.documentElement.dataset.pulseH5Tab !== 'chat') return;
      if (pageSession && document.documentElement.dataset.pulseH5Global === 'true') {
        openPage(pageSession.workspaceId, pageSession.sessionId);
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
      if (wasMobile && !isMobile) navigationId++;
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
    // enterChatTarget flushes the page target before routing. Run it after
    // React commits, unless a newer navigation already chose the surface.
    if (wasMobile && document.documentElement.dataset.pulseH5Global === 'true') {
      queueMicrotask(() => {
        if (navigationId === 0 && wasMobile) syncMobileChatSurface();
      });
    } else if (wasMobile) {
      syncMobileChatSurface();
    }
    return () => {
      navigationId++;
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

/**
 * Tracks whether the renderer is running inside the narrow mobile Web/H5 shell
 * and whether the Canvas tab has been entered at least once, so mobile startup
 * skips mounting hidden desktop chrome and defers Workbench until needed.
 */
export function useMobileWebMountState(): { isMobileWeb: boolean; mobileCanvasMounted: boolean } {
  const [isMobileWeb, setIsMobileWeb] = useState(() => isMobileWebViewport());
  const [mobileCanvasMounted, setMobileCanvasMounted] = useState(
    () => !isMobileWebViewport() || document.documentElement.dataset.pulseH5Tab === 'canvas',
  );

  useEffect(() => {
    if (typeof __PULSE_WEB_HOST__ !== 'undefined' && !__PULSE_WEB_HOST__) return undefined;
    if (document.documentElement.dataset.pulseWeb !== 'true') return undefined;
    const syncViewport = () => {
      const mobile = isMobileWebViewport();
      setIsMobileWeb(mobile);
      if (!mobile || document.documentElement.dataset.pulseH5Tab === 'canvas') {
        setMobileCanvasMounted(true);
      }
    };
    const onTabChange = (event: Event) => {
      const tab = (event as CustomEvent<string>).detail ?? document.documentElement.dataset.pulseH5Tab;
      if (tab === 'canvas') setMobileCanvasMounted(true);
    };
    syncViewport();
    const mq = typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 768px)') : null;
    mq?.addEventListener?.('change', syncViewport);
    window.addEventListener('resize', syncViewport);
    window.addEventListener('pulse-h5-tab-change', onTabChange);
    return () => {
      mq?.removeEventListener?.('change', syncViewport);
      window.removeEventListener('resize', syncViewport);
      window.removeEventListener('pulse-h5-tab-change', onTabChange);
    };
  }, []);

  return { isMobileWeb, mobileCanvasMounted };
}
