import { useLayoutEffect } from 'react';
import { H5_CHAT_HEADER_CHANGE } from '../../../../platform/web-host/types';
import { sessionTitleText } from './sessionTitle';

export function useMobileChatHeader(
  surface: 'page' | 'dock',
  storeId: string | undefined,
  title: string | undefined,
  workspace: string | undefined,
) {
  const web = typeof __PULSE_WEB_HOST__ !== 'undefined' && __PULSE_WEB_HOST__;
  useLayoutEffect(() => {
    if (!web) return;
    const refresh = () => window.dispatchEvent(new Event(H5_CHAT_HEADER_CHANGE));
    refresh();
    // Read the committed DOM after React removes or replaces this header.
    return () => queueMicrotask(refresh);
  }, [web, storeId, title, workspace]);

  if (!web) return;
  return {
    'data-chat-surface': surface,
    'data-chat-store': storeId,
    'data-chat-title': storeId && title ? sessionTitleText(title) : undefined,
    'data-chat-workspace': workspace,
  };
}
