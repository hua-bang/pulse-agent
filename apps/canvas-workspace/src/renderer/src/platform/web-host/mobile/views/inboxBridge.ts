import { GLOBAL_CHAT_STORE_ID } from '../../../../../../shared/agent-chat';
import { handlePrimaryHostDrawerAction } from '../../primaryHost';
import {
  H5_COMPOSER_READY_EVENT,
  H5_SEND_PROMPT_EVENT,
  type H5PromptRequest,
  type WebHostAuthSession,
} from '../../types';
import type { H5SessionState } from '../attention';
import { showH5ActionToast } from '../h5SafeDelete';
import type { PageSession } from '../taskReturn';
import type { MobileApi } from '../workspaceSwitch';
import type { H5WorkspaceOption } from './H5NewSessionModal';
import { mountH5Inbox, type H5InboxController } from './mountH5Inbox';

export interface InboxBridgeDeps {
  host: HTMLElement;
  api: MobileApi;
  session: WebHostAuthSession;
  usesGlobalChat: boolean;
  canEdit: boolean;
  sessionState: (workspaceId: string, sessionId: string) => H5SessionState | undefined;
  onOpenChat: (page: PageSession) => void;
  onOpenCanvas: (workspaceId: string) => void;
  onOpenInbox: () => void;
  onOpenSettings: () => void;
  onOpenTodaySheet?: () => void;
}

function dispatchPromptWithRetry(
  workspaceId: string,
  sessionId: string,
  prompt: string,
): () => void {
  const detail: H5PromptRequest = { workspaceId, sessionId, prompt, accepted: false };
  const attempt = () => {
    if (detail.accepted) return;
    window.dispatchEvent(new CustomEvent(H5_SEND_PROMPT_EVENT, { detail }));
    if (detail.accepted) cleanup();
  };
  const onReady = () => attempt();
  const timer = window.setTimeout(() => cleanup(), 6_000);
  const cleanup = () => {
    window.clearTimeout(timer);
    window.removeEventListener(H5_COMPOSER_READY_EVENT, onReady);
  };
  window.addEventListener(H5_COMPOSER_READY_EVENT, onReady);
  window.requestAnimationFrame(attempt);
  return cleanup;
}

export function bindH5Inbox(deps: InboxBridgeDeps): {
  sync: (next: {
    visible: boolean;
    workspaces: readonly H5WorkspaceOption[];
    activeWorkspaceId: string;
  }) => void;
  refreshSessions: () => void;
  destroy: () => void;
} {
  let cancelPendingPrompt: (() => void) | undefined;
  let inbox: H5InboxController | null = null;

  const onBackClick = () => deps.onOpenInbox();
  const backBtns = Array.from(
    deps.host.querySelectorAll<HTMLButtonElement>('[data-h5-action="back-inbox"]'),
  );
  for (const btn of backBtns) btn.addEventListener('click', onBackClick);

  const startNewSession = async (workspaceId: string, prompt: string): Promise<boolean> => {
    cancelPendingPrompt?.();
    const isGlobal = !workspaceId || workspaceId === GLOBAL_CHAT_STORE_ID;
    const scope = isGlobal
      ? { kind: 'global' as const }
      : { kind: 'workspace' as const, workspaceId };
    const created = await deps.api.agent?.newSession?.({ scope }).catch(() => null);
    let sessionId = created?.ok && created.activeSessionId ? created.activeSessionId : null;
    if (!sessionId && created?.ok) {
      const current = await deps.api.agent?.getCurrentSession?.({ scope }).catch(() => null);
      sessionId = current?.sessionId ?? null;
    }
    const targetScopeId = isGlobal ? GLOBAL_CHAT_STORE_ID : workspaceId;
    if (sessionId) {
      deps.onOpenChat({ workspaceId: targetScopeId, sessionId });
      if (prompt) {
        cancelPendingPrompt = dispatchPromptWithRetry(targetScopeId, sessionId, prompt);
      }
      return true;
    }
    showH5ActionToast(
      document.documentElement.lang.toLowerCase().startsWith('en')
        ? 'Could not create a new conversation. Please try again.'
        : '无法创建新会话，请稍后重试',
    );
    return false;
  };

  if (deps.usesGlobalChat) {
    inbox = mountH5Inbox(deps.host, {
      visible: false,
      api: deps.api,
      session: deps.session,
      workspaces: [],
      activeWorkspaceId: '',
      usesGlobalChat: deps.usesGlobalChat,
      canEdit: deps.canEdit,
      sessionState: deps.sessionState,
      onOpenSession: (workspaceId, sessionId) => deps.onOpenChat({ workspaceId, sessionId }),
      onStartNewSession: startNewSession,
      onOpenCanvas: deps.onOpenCanvas,
      onOpenSettings: deps.onOpenSettings,
      onOpenTodaySheet: deps.onOpenTodaySheet,
      onConnectDevice: () => {
        handlePrimaryHostDrawerAction('bind', (msg) => showH5ActionToast(msg), deps.session);
      },
    });
  }

  return {
    sync(next) {
      inbox?.update(next);
    },
    refreshSessions() {
      inbox?.refreshSessions();
    },
    destroy() {
      cancelPendingPrompt?.();
      for (const btn of backBtns) btn.removeEventListener('click', onBackClick);
      inbox?.destroy();
    },
  };
}
