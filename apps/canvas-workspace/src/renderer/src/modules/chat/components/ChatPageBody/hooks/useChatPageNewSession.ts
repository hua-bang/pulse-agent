import { useCallback, useEffect, useRef } from 'react';
import {
  GLOBAL_CHAT_STORE_ID,
  scheduledTaskIdFromStoreId,
  scopeSessionStoreId,
} from '../../../../../../../shared/agent-chat';
import { H5_DRAFT_RESUME_EVENT, type H5DraftResume } from '../../../../../platform/web-host/mobile/chatDraftBridge';
import type { AgentNewSessionResult, AgentScope } from '../../../../../types';
import {
  getChatComposerDraft,
  moveUnassignedChatComposerDraft,
} from '../../../composer/chatComposerDraftStore';
import { restoreComposerFocusAfterRender } from '../../utils/focusRecovery';

const isH5Chat = () => typeof __PULSE_WEB_HOST__ !== 'undefined' && __PULSE_WEB_HOST__
  && window.innerWidth <= 768 && document.documentElement.dataset.pulseH5Tab === 'chat';

/** Scheduled-task stores have no user-started conversations, so their drafts cannot resume there. */
function resumableScope(storeId: string): AgentScope | undefined {
  if (storeId === GLOBAL_CHAT_STORE_ID) return { kind: 'global' };
  if (!storeId || scheduledTaskIdFromStoreId(storeId)) return undefined;
  return { kind: 'workspace', workspaceId: storeId };
}

interface Options {
  agentScope: AgentScope;
  sessionStoreId: string;
  sessionLoading: boolean;
  busyElsewhere: boolean;
  pendingSessionId: string | null;
  focusInput: () => void;
  handleNewSession: () => Promise<Pick<AgentNewSessionResult, 'ok' | 'activeSessionId'>>;
  onClearBackStack?: () => void;
  onCreateNewSessionInScope?: (scope: AgentScope) => Promise<AgentNewSessionResult>;
  onNewSessionCreated?: (scope: AgentScope) => void;
}

/** Coordinates the two full-page New chat entry points and their focus handoff. */
export const useChatPageNewSession = ({
  agentScope,
  sessionStoreId,
  sessionLoading,
  busyElsewhere,
  pendingSessionId,
  focusInput,
  handleNewSession,
  onClearBackStack,
  onCreateNewSessionInScope,
  onNewSessionCreated,
}: Options) => {
  const pendingNewSessionFocusRef = useRef<Element | null>(null);

  /** Resolves to the created conversation ID, or null when nothing was created. */
  const startNewSessionInScope = useCallback(async (
    targetScope: AgentScope,
    trigger: Element | null,
  ): Promise<string | null> => {
    // New chat must stay available WHILE this surface streams: the run is
    // session-anchored, so creating a session archives the running one and the
    // run keeps writing to its archived copy. Only a pointer swap
    // (sessionLoading) or another surface owning the current session
    // (busyElsewhere) blocks it.
    if (sessionLoading || busyElsewhere || (isH5Chat() && pendingSessionId)) return null;
    onClearBackStack?.();

    // A new session reads its own key. Preserve both the previous session and
    // any unassigned draft created before a session ID was available.
    const targetStoreId = scopeSessionStoreId(targetScope);
    if (targetStoreId === sessionStoreId) {
      const result = await handleNewSession();
      if (result.ok) {
        onNewSessionCreated?.(targetScope);
        restoreComposerFocusAfterRender(focusInput, trigger);
      }
      return result.ok ? result.activeSessionId ?? null : null;
    }

    if (!onCreateNewSessionInScope) return null;
    const result = await onCreateNewSessionInScope(targetScope);
    if (result.ok) {
      onNewSessionCreated?.(targetScope);
      pendingNewSessionFocusRef.current = trigger;
    }
    return result.ok ? result.activeSessionId ?? null : null;
  }, [
    busyElsewhere,
    focusInput,
    handleNewSession,
    onClearBackStack,
    onCreateNewSessionInScope,
    onNewSessionCreated,
    pendingSessionId,
    sessionLoading,
    sessionStoreId,
  ]);

  const handleNewSessionFromTopbar = useCallback(() => {
    void startNewSessionInScope(isH5Chat() ? agentScope : { kind: 'global' }, document.activeElement);
  }, [agentScope, startNewSessionInScope]);

  const handleNewSessionFromRail = useCallback((trigger: Element | null) => {
    void startNewSessionInScope({ kind: 'global' }, trigger);
  }, [startNewSessionInScope]);

  const handleNewSessionInWorkspace = useCallback((workspaceId: string, trigger: Element | null) => {
    void startNewSessionInScope({ kind: 'workspace', workspaceId }, trigger);
  }, [startNewSessionInScope]);

  // H5 recovery of a draft typed before its conversation had an ID.
  useEffect(() => {
    if (typeof __PULSE_WEB_HOST__ === 'undefined' || !__PULSE_WEB_HOST__) return;
    const onResume = (event: Event) => {
      const detail = (event as CustomEvent<H5DraftResume>).detail;
      if (!detail || detail.accepted || !isH5Chat()) return;
      const targetScope = resumableScope(detail.storeId);
      if (!targetScope) return;
      detail.accepted = true;
      const { input, attachments } = getChatComposerDraft(detail.storeId);
      if (!input.trim() && !attachments.length) {
        detail.done = Promise.resolve(false);
        return;
      }
      // Move the draft into the conversation this request created, by ID. An open
      // composer of the same store (for example a reused empty conversation) still
      // receives it, and no other conversation can.
      detail.done = startNewSessionInScope(targetScope, null).then(
        sessionId => sessionId ? moveUnassignedChatComposerDraft(detail.storeId, sessionId) : false,
        () => false,
      );
    };
    window.addEventListener(H5_DRAFT_RESUME_EVENT, onResume);
    return () => window.removeEventListener(H5_DRAFT_RESUME_EVENT, onResume);
  }, [startNewSessionInScope]);

  useEffect(() => {
    if (!pendingNewSessionFocusRef.current || pendingSessionId || sessionLoading) return;
    const trigger = pendingNewSessionFocusRef.current;
    pendingNewSessionFocusRef.current = null;
    restoreComposerFocusAfterRender(focusInput, trigger);
  }, [focusInput, pendingSessionId, sessionLoading]);

  return {
    handleNewSessionFromRail,
    handleNewSessionFromTopbar,
    handleNewSessionInWorkspace,
  };
};
