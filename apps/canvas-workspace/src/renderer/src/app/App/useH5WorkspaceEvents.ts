import { useEffect, useRef } from 'react';
import {
  H5_CREATE_WORKSPACE_EVENT,
  H5_EXIT_GLOBAL_CHAT_EVENT,
  H5_JOIN_SHARED_EVENT,
  H5_OPEN_GLOBAL_CHAT_EVENT,
  H5_SELECT_WORKSPACE_EVENT,
  H5_WORKSPACE_CREATED_EVENT,
} from '../../platform/web-host/types';

interface H5WorkspaceActions {
  create: (name: string) => string;
  select: (id: string) => void;
  openJoinShared?: () => void;
  openGlobalChat?: () => void;
  exitGlobalChat?: () => void;
}

/**
 * The H5 shell is plain DOM outside React, so it asks for a new, selected, or
 * joined workspace (or global Agent chat) through window events. Only the Web
 * build mounts that shell.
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
      const id = (event as CustomEvent<{ id?: string }>).detail?.id;
      if (id) latest.current.select(id);
    };
    const onJoin = () => latest.current.openJoinShared?.();
    const onOpenGlobalChat = () => latest.current.openGlobalChat?.();
    const onExitGlobalChat = () => latest.current.exitGlobalChat?.();
    window.addEventListener(H5_CREATE_WORKSPACE_EVENT, onCreate);
    window.addEventListener(H5_SELECT_WORKSPACE_EVENT, onSelect);
    window.addEventListener(H5_JOIN_SHARED_EVENT, onJoin);
    window.addEventListener(H5_OPEN_GLOBAL_CHAT_EVENT, onOpenGlobalChat);
    window.addEventListener(H5_EXIT_GLOBAL_CHAT_EVENT, onExitGlobalChat);
    if (
      window.innerWidth <= 768 &&
      document.documentElement.dataset.pulseH5Global === 'true' &&
      document.documentElement.dataset.pulseH5Tab === 'chat'
    ) {
      latest.current.openGlobalChat?.();
    }
    return () => {
      window.removeEventListener(H5_CREATE_WORKSPACE_EVENT, onCreate);
      window.removeEventListener(H5_SELECT_WORKSPACE_EVENT, onSelect);
      window.removeEventListener(H5_JOIN_SHARED_EVENT, onJoin);
      window.removeEventListener(H5_OPEN_GLOBAL_CHAT_EVENT, onOpenGlobalChat);
      window.removeEventListener(H5_EXIT_GLOBAL_CHAT_EVENT, onExitGlobalChat);
    };
  }, []);
}
