import { isMobileWebViewport } from '../../../../shared/canvasMotion';
import { useCallback, useEffect, useMemo, useRef, type KeyboardEventHandler } from 'react';
import { SessionBackBar } from '../SessionBackBar';
import { useChatComposerController } from '../ChatComposer/useChatComposerController';
import { isExternalOnlyRoleMessage } from '../../mentions/roleMentionItems';
import { useAppShell } from '../../../../shared/appShell';
import { useI18n } from '../../../../i18n';
import { isImeComposing } from '../../../../utils/ime';
import type { ChatTarget } from '../../target';
import { useRegisterChatTarget } from '../../target/useRegisterChatTarget';
import { ChatConversationStatus } from '../ChatConversationStatus';
import { useChatPageTargetContext } from './hooks/useChatPageTargetContext';
import { useChatPageJumpNavigation } from './hooks/useChatPageJumpNavigation';
import { useChatPageSessionRail } from './hooks/useChatPageSessionRail';
import { useRunningConversationKeys, useWaitingClarificationKeys } from '../../sessions/useScopeRunningSessions';
import { useChatPagePendingSession } from './hooks/useChatPagePendingSession';
import { useSubmitDomReviewComments } from '../ChatComposer/useSubmitDomReviewComments';
import { useSubmitPrompt } from '../ChatComposer/useSubmitPrompt';
import { submitQuickAction } from '../ChatComposer/submitQuickAction';
import { scopeSessionStoreId } from '../../../../../../shared/agent-chat';
import { useChatPageDockControls } from './hooks/useChatPageDockControls';
import { useChatPageNewSession } from './hooks/useChatPageNewSession';
import { useConversationCompletionNotices } from '../../sessions/useConversationCompletionNotices';
import type { ChatViewProps } from '../ChatView/types';
import type { ChatPageBodyProps } from './types';
import { useAddReplyToCanvas } from '../../runtime/useAddReplyToCanvas';
import { messageSessionTitleSource } from '../utils/sessionTitle';
export const useChatPageBodyController = ({
  agentScope,
  contextSnapshot,
  executionPolicy = agentScope.kind === 'scheduled' ? 'scheduled' : 'auto',
  initialPendingSessionId,
  pendingSessionId,
  pendingSessionIntentId,
  selectedSessionKey = null,
  pendingSessionKey = null,
  onSessionConsumed,
  onCreateNewSessionInScope,
  onNewSessionCreated,
  onActiveSessionResolved,
  onSelectSession,
  onJumpToSession,
  backEntry,
  onPushBackEntry,
  onBackToSession,
  onClearBackStack,
  onWorkspaceContextRequest,
  allWorkspaces,
  nodes,
  knowledgeTags,
  rootFolder,
  onExit,
  onNodeFocus,
  railCollapsed,
  onToggleRail,
  onOpenAppSettings,
  fixedChat,
}: ChatPageBodyProps) => {
  const { t } = useI18n();
  const { notify } = useAppShell();
  const workspaceId = agentScope.kind === 'workspace' ? agentScope.workspaceId : undefined;
  const addReplyToCanvas = useAddReplyToCanvas(workspaceId);
  const workspaceLabel = workspaceId
    ? allWorkspaces.find(workspace => workspace.id === workspaceId)?.name
    : undefined;
  const {
    dockTabs,
    dockTabsVisible,
    canvasTabActive,
    handleToggleDockTabs,
    handleToggleWorkspaceCanvas,
  } = useChatPageDockControls({ workspaceId, allWorkspaces, railCollapsed, onToggleRail });
  const scopeId = scopeSessionStoreId(agentScope);
  const sessionStoreId = scopeSessionStoreId(agentScope);
  const {
    inheritedContextChips,
    removeInheritedContext,
    requestContext,
    resolvedContextSnapshot,
    scopeLabel,
  } = useChatPageTargetContext({
    agentScope,
    allWorkspaces,
    contextSnapshot,
    executionPolicy,
    fixedTitle: fixedChat?.title,
  });
  const {
    abort,
    activeSessionId,
    addImageToCanvas,
    answerClarification,
    attachmentSendBlocked,
    attachments,
    conversationError,
    busyElsewhere,
    canvasModels,
    clarifyInput,
    clarificationAnswering,
    clarificationError,
    clearInput,
    collapsedSections,
    deleteSession,
    disposeCurrentTurn,
    editableRef,
    editUserMessage,
    expandedTools,
    forkMessage,
    focusInput,
    handleAttachFiles,
    handleInput,
    handleKeyDown,
    handleLoadSession,
    handleNewSession,
    handlePaste,
    input,
    insertDomSelectionMention,
    insertNodeMention,
    insertSkillMention,
    insertFileMention,
    insertTabMention,
    insertText,
    loading,
    mentionIndex,
    mentionItems,
    mentionLoading,
    mentionOpen,
    messageTools,
    messages,
    otherSessions,
    currentScopeName,
    pendingClarify,
    regenerateAssistantMessage,
    relay,
    stopRelay,
    removeAttachment,
    renameSession,
    retryAttachment,
    retrySession,
    runInputSubmitting,
    runQueue,
    selectMention,
    sendMessage,
    conversationSessionId,
    sessions, sessionsLoading, sessionsStoreId, sessionLoading,
    sessionError,
    setClarifyInput,
    setMentionIndex,
    streamingTools,
    submitCurrentInput,
    submitCurrentInputDuringRun,
    toggleSection,
    toggleSessionPinned,
    toggleToolExpand,
  } = useChatComposerController({
    agentScope,
    scopeLabel,
    allWorkspaces,
    nodes,
    knowledgeTags,
    rootFolder,
    dockTabs,
    collectStructuredContext: true,
    eagerLoad: true,
    getRequestContext: () => requestContext,
    // A pending selection owns the initial history fetch across kept-alive scopes.
    skipInitialHistory: initialPendingSessionId !== null || pendingSessionId !== null,
  });
  const chatDestinationLabel = agentScope.kind === 'workspace' ? workspaceLabel : undefined;
  const hasDraft = Boolean(input.trim() || attachments.length);
  const afterCreate = useCallback((scope: typeof agentScope) => {
    onNewSessionCreated?.(scope);
    if (hasDraft && activeSessionId && isMobileWebViewport() && document.documentElement.dataset.pulseH5Tab === 'chat') {
      window.dispatchEvent(new Event('pulse-h5-draft-retained'));
    }
  }, [activeSessionId, hasDraft, onNewSessionCreated]);
  const newSession = useChatPageNewSession({ agentScope, sessionStoreId, sessionLoading, busyElsewhere, pendingSessionId, focusInput, handleNewSession, onClearBackStack, onCreateNewSessionInScope, onNewSessionCreated: afterCreate });

  const handleTargetSkillChat = useCallback(async (skillName: string) => {
    if (loading || sessionLoading || busyElsewhere) throw new Error(t('chat.generating'));
    const created = await handleNewSession();
    if (!created.ok) throw new Error(created.error ?? t('chat.sessionNewFailed'));
    onClearBackStack?.();
    clearInput();
    insertSkillMention(skillName);
  }, [busyElsewhere, clearInput, handleNewSession, insertSkillMention, loading, onClearBackStack, sessionLoading, t]);

  const target = useMemo<ChatTarget>(() => ({
    surface: 'page',
    scope: agentScope,
    scopeId,
    sessionId: activeSessionId,
    composerId: `page:${scopeId}`,
    contextSnapshot: resolvedContextSnapshot,
    executionPolicy,
  }), [activeSessionId, agentScope, executionPolicy, resolvedContextSnapshot, scopeId]);

  useEffect(() => {
    if (!workspaceId) return;
    onWorkspaceContextRequest?.(workspaceId);
  }, [onWorkspaceContextRequest, workspaceId]);

  useEffect(() => {
    if (!pendingSessionId && !sessionLoading && activeSessionId) {
      onActiveSessionResolved?.(activeSessionId, sessionsStoreId);
    }
  }, [activeSessionId, onActiveSessionResolved, pendingSessionId, sessionLoading, sessionsStoreId]);

  // History rows can still belong to the previous store while the page changes scope.
  const mobileStoreId = typeof __PULSE_WEB_HOST__ !== 'undefined' && __PULSE_WEB_HOST__
    && !fixedChat && !pendingSessionId && !sessionLoading && !sessionError
    && activeSessionId === conversationSessionId ? scopeId : undefined;
  useEffect(() => {
    if (!mobileStoreId || !activeSessionId || window.innerWidth > 768) return;
    window.dispatchEvent(new CustomEvent('pulse-h5-session-resolved', {
      detail: { sessionId: activeSessionId, workspaceId: mobileStoreId },
    }));
  }, [activeSessionId, mobileStoreId]);

  const retrySessionTransition = useChatPagePendingSession({ handleLoadSession, onAbandonCurrentTurn: disposeCurrentTurn, onJumpToSession, onSessionConsumed, pendingSessionId, pendingSessionIntentId, retrySession, sessionStoreId });

  const notConfigured = canvasModels.status !== undefined && !canvasModels.status.apiKeyPresent;

  const openModelSettingsWithHint = useCallback(() => {
    onOpenAppSettings('models');
    notify({
      tone: 'info',
      title: t('chat.configureModelToastTitle'),
      description: t('chat.configureModelToastDescription'),
      autoCloseMs: 2200,
    });
  }, [notify, onOpenAppSettings, t]);

  const submitDomReviewComments = useSubmitDomReviewComments({
    blocked: loading || sessionLoading || busyElsewhere || Boolean(sessionError),
    focusInput, notConfigured, openModelSettingsWithHint, requestContext, sendMessage,
  });
  const startPromptSession = useCallback(async () => {
    const created = await handleNewSession();
    if (created.ok) onClearBackStack?.();
    return created;
  }, [handleNewSession, onClearBackStack]);
  const submitPrompt = useSubmitPrompt({
    blocked: loading || sessionLoading || busyElsewhere || Boolean(sessionError),
    focusInput, notConfigured, openModelSettingsWithHint, requestContext, sendMessage,
    conversationSessionId,
    handleNewSession: startPromptSession,
  });
  // The page mounts on entry (Ctrl+Shift+L, sidebar, a session link), so put
  // the caret in the composer once it is ready, unless the user already
  // focused another text field.
  const autoFocusedRef = useRef(false);
  useEffect(() => {
    if (autoFocusedRef.current || sessionLoading) return;
    const frame = requestAnimationFrame(() => {
      autoFocusedRef.current = true;
      const active = document.activeElement;
      if (active instanceof HTMLElement && active.closest('input, textarea, [contenteditable="true"]')) return;
      focusInput();
    });
    return () => cancelAnimationFrame(frame);
  }, [focusInput, sessionLoading]);

  useRegisterChatTarget(target, {
    insertNode: busyElsewhere || sessionLoading ? undefined : insertNodeMention,
    insertDomSelection: busyElsewhere || sessionLoading ? undefined : insertDomSelectionMention,
    insertFile: busyElsewhere || sessionLoading ? undefined : insertFileMention,
    insertTab: busyElsewhere || sessionLoading ? undefined : insertTabMention,
    insertText: busyElsewhere || sessionLoading ? undefined : insertText,
    startSkillChat: handleTargetSkillChat,
    submitDomReview: submitDomReviewComments,
    submitPrompt:
      busyElsewhere || sessionLoading || loading || activeSessionId !== conversationSessionId
        ? undefined
        : submitPrompt,
    focus: focusInput,
  });

  const openModelSettingsFromSwitcher = useCallback(() => {
    if (notConfigured) {
      openModelSettingsWithHint();
      return;
    }
    onOpenAppSettings('models');
  }, [notConfigured, onOpenAppSettings, openModelSettingsWithHint]);

  const handleQuickAction = useCallback(async (prompt: string) => {
    if (loading || sessionLoading || busyElsewhere || attachmentSendBlocked || sessionError) return;
    if (notConfigured) {
      openModelSettingsWithHint();
      return;
    }
    if (!prompt) {
      focusInput();
      return;
    }

    await submitQuickAction({
      prompt, requestContext, attachments, sendMessage, clearInput,
    });
  }, [attachmentSendBlocked, attachments, busyElsewhere, clearInput, focusInput, loading, notConfigured, openModelSettingsWithHint, requestContext, sendMessage, sessionError, sessionLoading]);

  const handleSubmit = useCallback(async () => {
    if (notConfigured && !isExternalOnlyRoleMessage(input)) {
      openModelSettingsWithHint();
      return false;
    }
    return await submitCurrentInput();
  }, [input, notConfigured, openModelSettingsWithHint, submitCurrentInput]);

  const handleComposerKeyDown = useCallback<KeyboardEventHandler<HTMLDivElement>>((event) => {
    const mentionSelecting = mentionOpen && mentionItems.length > 0;
    const hasDraft = Boolean(input.trim() || attachments.length > 0);
    if (
      notConfigured
      && !isExternalOnlyRoleMessage(input)
      && hasDraft
      && !mentionSelecting
      && !isMobileWebViewport() && event.key === 'Enter'
      && !event.shiftKey
      && !isImeComposing(event)
    ) {
      event.preventDefault();
      openModelSettingsWithHint();
      return;
    }
    handleKeyDown(event);
  }, [attachments.length, handleKeyDown, input, mentionItems.length, mentionOpen, notConfigured, openModelSettingsWithHint]);

  // Clicking a mention chip should jump back to the canvas and focus the node.
  const handleNodeFocus = useCallback((nodeId: string) => {
    if (!workspaceId) return;
    onNodeFocus?.(workspaceId, nodeId);
    onExit();
  }, [onExit, onNodeFocus, workspaceId]);

  const {
    anchors,
    onJumpAnchor: handleJumpAnchor,
    onSessionJump: handleSessionJump,
  } = useChatPageJumpNavigation({
    agentScope,
    allWorkspaces,
    messages,
    scopeId,
    handleLoadSession,
    onJumpToSession,
    onPushBackEntry,
    onSelectSession,
  });

  const handleEditUserMessage = useCallback(
    (messageIndex: number, newContent: string) => (
      sessionError ? Promise.resolve(false) : editUserMessage(messageIndex, newContent)
    ),
    [editUserMessage, sessionError],
  );

  const handleRegenerate = useCallback(
    (messageIndex: number) => (
      sessionError ? Promise.resolve(false) : regenerateAssistantMessage(messageIndex)
    ),
    [regenerateAssistantMessage, sessionError],
  );

  const sessionInteractionDisabled = loading || sessionLoading || busyElsewhere;
  const sessionRailDisabled = sessionLoading;
  const newSessionDisabled = sessionLoading || busyElsewhere;
  const runningConversationKeys = useRunningConversationKeys([
    scopeSessionStoreId(agentScope), sessionsStoreId,
    ...otherSessions.map(session => session.sourceWorkspaceId),
  ]); // rail "Running" markers
  const waitingClarificationKeys = useWaitingClarificationKeys();
  const completionStatuses = useConversationCompletionNotices({ selectedSessionKey });
  const sessionRail = useChatPageSessionRail({
    agentScope,
    allWorkspaces,
    currentScopeName,
    sessionsLoading,
    otherSessions,
    selectedSessionKey,
    sessions,
    sessionsStoreId,
    pendingSessionKey: sessionLoading ? pendingSessionKey : null,
    disabled: sessionRailDisabled,
    newSessionDisabled,
    runningConversationKeys,
    waitingClarificationKeys,
    completionStatuses,
    focusInput,
    handleNewSession,
    onNewSessionDraft: newSession.handleNewSessionFromRail,
    onNewSessionInWorkspace: newSession.handleNewSessionInWorkspace,
    onClearBackStack,
    onSelectSession,
    renameSession,
    deleteSession,
    toggleSessionPinned,
  });

  const viewProps: ChatViewProps = {
    chrome: {
      className: 'chat-page-body',
      onNewSession: newSessionDisabled ? undefined : newSession.handleNewSessionFromTopbar,
      ownsPageFocus: true,
      banner: <>
        <ChatConversationStatus sessionLoadingFeedback="external"
          sessionLoading={sessionLoading}
          hasMessages={messages.length > 0}
          busyElsewhere={busyElsewhere}
          sessionError={sessionError}
          onRetrySession={retrySessionTransition}
          conversationError={conversationError}
          disabled={sessionInteractionDisabled}
        />
        {fixedChat?.banner ?? (backEntry && onBackToSession ? (
          <SessionBackBar entry={backEntry} disabled={sessionInteractionDisabled} onBack={onBackToSession} />
        ) : undefined)}
      </>,
    },
    thread: {
      messages, loading, agentScope, sessionLoading, workspaceId: scopeId, rootFolder,
      streamingTools, messageTools, collapsedSections, expandedTools, pendingClarify,
      clarificationAnswering, clarificationError, relay, onStopRelay: stopRelay, clarifyInput,
      onClarifyInputChange: setClarifyInput, onAnswerClarification: answerClarification,
      onToggleSection: toggleSection, onToggleToolExpand: toggleToolExpand,
      onAddImageToCanvas: addImageToCanvas, onAddReplyToCanvas: addReplyToCanvas,
      onNodeFocus: handleNodeFocus,
      conversationKey: conversationSessionId ?? scopeId, anchorSurface: 'page',
      onEditUserMessage: handleEditUserMessage,
      onRegenerate: handleRegenerate, onFork: forkMessage, onSessionJump: handleSessionJump,
    },
    context: {
      nodes, selectedContext: inheritedContextChips,
      onRemoveContext: removeInheritedContext, onQuickAction: handleQuickAction,
      emptyState: fixedChat ? <div className="chat-page-empty-spacer" /> : undefined,
      emptyStateVariant: agentScope.kind === 'global' ? 'global' : 'canvas',
    },
    composer: {
      inputPlaceholder: agentScope.kind === 'scheduled'
        ? t('scheduled.followUpPlaceholder')
        : agentScope.kind === 'workspace'
          ? t('chat.askWorkspace', { name: scopeLabel })
          : t('chat.askAnything'),
      input, attachments, editableRef, mentionOpen, mentionItems, mentionLoading, mentionIndex,
      onSelectMention: selectMention, onMentionIndexChange: setMentionIndex,
      onInput: handleInput, onKeyDown: handleComposerKeyDown, onPaste: handlePaste,
      onAttachFiles: handleAttachFiles, onRemoveAttachment: removeAttachment,
      onInsertFile: sessionLoading ? undefined : insertFileMention,
      onRetryAttachment: retryAttachment,
      sendDisabled: attachmentSendBlocked || busyElsewhere || Boolean(sessionError),
      interactionDisabled: busyElsewhere, runInputDisabled: runInputSubmitting,
      onSubmit: handleSubmit, onQueue: () => submitCurrentInputDuringRun('follow-up'),
      queuedInputs: runQueue?.queuedInputs, steeringInputId: runQueue?.steeringInputId,
      onSteerQueued: runQueue?.steerQueuedInput, onRemoveQueued: runQueue?.removeQueuedInput,
      onAbort: runQueue?.abortAndClearQueue ?? abort, modelStatus: canvasModels.status, modelSelection: canvasModels.selection,
      modelLabel: canvasModels.selectedLabel, onSelectModel: canvasModels.selectModel,
      onOpenModelSettings: openModelSettingsFromSwitcher, contextComposer: true,
    },
  };

  const firstMessageTitle = () => messageSessionTitleSource(
    messages.find(message => message.role === 'user'), t('chat.imageFallback'),
  );

  return {
    showRail: !fixedChat,
    railCollapsed,
    sessionRail,
    topbar: {
      mobileStoreId,
      mobileSessionId: mobileStoreId ? activeSessionId ?? undefined : undefined,
      mobileTitleSource: mobileStoreId && (sessionRail.allSessions.find(session =>
        session.workspaceId === mobileStoreId && session.sessionId === activeSessionId
      )?.preview || firstMessageTitle()),
      fixedTitle: fixedChat?.title,
      sessionTitleSource: sessionRail.allSessions.find(session => session.isCurrent)?.preview
        || firstMessageTitle(),
      workspaceLabel: chatDestinationLabel,
      canvasTabActive,
      onOpenCanvas: !fixedChat && agentScope.kind === 'workspace' ? handleToggleWorkspaceCanvas : undefined,
      railCollapsed,
      onToggleRail,
      anchors,
      onJumpAnchor: handleJumpAnchor,
      onNewSession: newSession.handleNewSessionFromTopbar,
      newSessionDisabled,
      dockTabsVisible,
      onToggleDockTabs: handleToggleDockTabs,
    },
    viewProps,
    chatRoom: {
      reloadSession: (targetSessionId?: string) => {
        const sid = targetSessionId && targetSessionId !== workspaceId ? targetSessionId : activeSessionId;
        return sid ? handleLoadSession(sid, undefined, true) : retrySession();
      },
      sendMessage: (message: string) => sendMessage(message, requestContext),
      clearInput,
    },
  };
};
