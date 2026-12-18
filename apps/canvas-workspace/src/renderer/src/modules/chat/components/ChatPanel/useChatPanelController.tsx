import { isMobileWebViewport } from '../../../../shared/canvasMotion';
import { useCallback, useEffect, useMemo, useRef, type KeyboardEventHandler } from 'react';
import { ChatAnchors } from '../ChatAnchors';
import { ChatHeader } from './ChatHeader';
import { SessionTitle } from '../SessionTitle';
import { messageSessionTitleSource, sessionTitleText } from '../utils/sessionTitle';
import './index.css';
import type { ChatViewProps } from '../ChatView/types';
import { SessionBackBar } from '../SessionBackBar';
import { useChatComposerController } from '../ChatComposer/useChatComposerController';
import { isExternalOnlyRoleMessage } from '../../mentions/roleMentionItems';
import { useComposerRequest } from './hooks/useComposerRequest';
import { useH5NodeAsk, useMentionRegistration } from './hooks/usePanelMentions';
import { useAppShell } from '../../../../shared/appShell';
import type { AgentRequestContext } from '../../../../types';
import type { AgentScope } from '../../../../types';
import type { ChatPanelProps } from './types';
import { useI18n } from '../../../../i18n';
import { isImeComposing } from '../../../../utils/ime';
import { useStartSkillChat } from './hooks/useStartSkillChat';
import { useSubmitDomReviewComments } from '../ChatComposer/useSubmitDomReviewComments';
import { useSubmitPrompt } from '../ChatComposer/useSubmitPrompt';
import {
  type ChatTarget,
} from '../../target';
import { scopeSessionStoreId } from '../../../../../../shared/agent-chat';
import { useRegisterChatTarget } from '../../target/useRegisterChatTarget';
import { ChatConversationStatus } from '../ChatConversationStatus';
import { useChatPanelContext } from './hooks/useChatPanelContext';
import { useChatPanelSessionNavigation } from './hooks/useChatPanelSessionNavigation';
import { submitQuickAction } from '../ChatComposer/submitQuickAction';
import { useAddReplyToCanvas } from '../../runtime/useAddReplyToCanvas';
export const useChatPanelController = ({
  workspaceId,
  agentScope: agentScopeProp,
  knowledgeMode = false,
  banner,
  pendingLabel,
  allWorkspaces,
  nodes,
  knowledgeTags,
  dockTabs,
  contextNodes,
  contextTags,
  contextCanvases,
  contextScheduledTasks,
  composerRequest, onComposerRequestHandled,
  onRemoveContext,
  rootFolder,
  onClose,
  onResizeStart,
  onNodeFocus,
  onOpenAppSettings,
  onOpenWorkspaceSettings,
  onRegisterInsertMention,
  onRegisterStartSkillChat,
  onRegisterInsertDomSelectionMention,
  onRegisterInsertTabMention,
  onRegisterSubmitDomReviewComments,
  onRegisterSubmitPrompt,
  onTurnComplete,
  chatTargetActive = true,
  chatTargetLabel,
  sessionRefreshKey,
  requestedSessionId,
  onOpenSessionInScope,
}: ChatPanelProps): ChatViewProps & { chatRoom: { reloadSession: (sessionId?: string) => Promise<unknown> | void; sendMessage: (message: string) => Promise<boolean>; clearInput: () => void } } => {
  const { t } = useI18n();
  const { notify } = useAppShell();
  const executionMode = 'auto' as const;
  const requestContextRef = useRef<AgentRequestContext>();

  const agentScope = useMemo<AgentScope>(
    () => agentScopeProp ?? { kind: 'workspace', workspaceId: workspaceId ?? '' },
    [agentScopeProp, workspaceId],
  );
  const scopeWorkspaceId = agentScope.kind === 'workspace' ? agentScope.workspaceId : undefined;
  const addReplyToCanvas = useAddReplyToCanvas(scopeWorkspaceId);
  const scopeId = scopeSessionStoreId(agentScope);
  const scopeLabel = chatTargetLabel
    ?? (agentScope.kind === 'global'
      ? t('chat.scope.global')
      : agentScope.kind === 'scheduled'
        ? t('chat.scope.scheduled')
        : allWorkspaces?.find(workspace => workspace.id === agentScope.workspaceId)?.name
          ?? agentScope.workspaceId);
  const settingsButtonLabel = scopeWorkspaceId && onOpenWorkspaceSettings
    ? t('workspaceSettings.ariaLabel')
    : t('chat.modelSettings');
  const handleOpenScopeSettings = useCallback(() => {
    if (scopeWorkspaceId && onOpenWorkspaceSettings) {
      onOpenWorkspaceSettings(scopeWorkspaceId);
      return;
    }
    onOpenAppSettings('models');
  }, [onOpenAppSettings, onOpenWorkspaceSettings, scopeWorkspaceId]);

  const {
    abort,
    activeSessionId,
    addImageToCanvas,
    answerClarification,
    attachmentSendBlocked,
    attachments,
    conversationError,
    conversationReady,
    busyElsewhere,
    canvasModels,
    clarifyInput,
    clarificationAnswering,
    clarificationError,
    clearInput,
    editUserMessage,
    regenerateAssistantMessage,
    relay,
    stopRelay,
    collapsedSections,
    editableRef,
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
    closeSessionMenu,
    openSessionMenu,
    otherSessions,
    pendingClarify,
    removeAttachment,
    renameSession,
    deleteSession,
    toggleSessionPinned,
    retryAttachment,
    retrySession,
    runInputSubmitting,
    runQueue,
    replaceInput,
    selectMention,
    sendMessage,
    conversationSessionId,
    sessionMenuOpen,
    sessionMenuRef,
    sessions,
    sessionsLoading,
    sessionLoading,
    sessionError,
    setClarifyInput,
    setMentionIndex,
    streamingTools,
    submitCurrentInput,
    submitCurrentInputDuringRun,
    toggleSection,
    toggleToolExpand,
  } = useChatComposerController({
    agentScope,
    scopeLabel,
    allWorkspaces,
    nodes,
    rootFolder,
    knowledgeTags,
    dockTabs,
    collectStructuredContext: true,
    eagerLoad: typeof __PULSE_WEB_HOST__ !== 'undefined' && __PULSE_WEB_HOST__ && chatTargetActive && window.innerWidth <= 768,
    conversationVisible: chatTargetActive,
    getRequestContext: () => requestContextRef.current });

  const mentionsDisabled = busyElsewhere || sessionLoading;
  const draftReady = conversationReady && conversationSessionId === activeSessionId && !sessionError;
  useMentionRegistration(onRegisterInsertMention, insertNodeMention, mentionsDisabled);
  useH5NodeAsk(
    chatTargetActive && draftReady && !mentionsDisabled ? scopeWorkspaceId : undefined,
    nodes,
    editableRef,
    insertNodeMention,
  );
  // A requested session also opens on mount, so the ref starts empty then.
  const previousSessionRefreshKeyRef = useRef<typeof sessionRefreshKey | null>(
    requestedSessionId ? null : sessionRefreshKey,
  );
  useEffect(() => {
    if (Object.is(previousSessionRefreshKeyRef.current, sessionRefreshKey)) return;
    previousSessionRefreshKeyRef.current = sessionRefreshKey;
    void (requestedSessionId ? handleLoadSession(requestedSessionId) : retrySession());
  }, [handleLoadSession, requestedSessionId, retrySession, sessionRefreshKey]);

  useMentionRegistration(onRegisterInsertDomSelectionMention, insertDomSelectionMention, mentionsDisabled);
  useMentionRegistration(onRegisterInsertTabMention, insertTabMention, mentionsDisabled);

  const onTurnCompleteRef = useRef(onTurnComplete);
  onTurnCompleteRef.current = onTurnComplete;
  const prevLoadingRef = useRef(false);
  useEffect(() => {
    if (prevLoadingRef.current && !loading) onTurnCompleteRef.current?.();
    prevLoadingRef.current = loading;
  }, [loading]);

  const { requestContext, selectedContext } = useChatPanelContext({
    contextNodes,
    contextTags,
    contextCanvases,
    contextScheduledTasks,
    executionMode,
  });
  requestContextRef.current = requestContext;

  const firstUserMessage = useMemo(() => (
    sessions.find(session => session.sessionId === activeSessionId)?.title
    || messageSessionTitleSource(messages.find(message => message.role === 'user'), t('chat.imageFallback'))
  ), [activeSessionId, messages, sessions, t]);

  const sessionTitle = useMemo(() => {
    if (!firstUserMessage) return t('chat.newAiChat');
    const fallback = requestContext.scope === 'selected_nodes'
      ? t('chat.quick.organizeSelection')
      : t('chat.quick.analyzeRelations');
    const title = sessionTitleText(firstUserMessage) || fallback;
    return title.length > 24 ? `${title.slice(0, 23)}…` : title;
  }, [firstUserMessage, requestContext.scope, t]);

  // Undefined status is still loading; only resolved false opens Settings.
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
  const submitPrompt = useSubmitPrompt({
    blocked: loading || sessionLoading || busyElsewhere || Boolean(sessionError),
    focusInput, notConfigured, openModelSettingsWithHint, requestContext, sendMessage,
    conversationSessionId, handleNewSession,
  });

  // Register only once a send can start: a cold dock flushes its waiting
  // submissions into the first registered handler.
  const acceptsSubmissions = conversationReady && !loading && !sessionLoading && !busyElsewhere;

  useEffect(() => {
    if (!onRegisterSubmitDomReviewComments || !acceptsSubmissions) return;
    return onRegisterSubmitDomReviewComments(submitDomReviewComments);
  }, [acceptsSubmissions, onRegisterSubmitDomReviewComments, submitDomReviewComments]);

  useEffect(() => {
    if (!onRegisterSubmitPrompt || !acceptsSubmissions) return;
    return onRegisterSubmitPrompt(submitPrompt);
  }, [acceptsSubmissions, onRegisterSubmitPrompt, submitPrompt]);

  const chatTarget = useMemo<ChatTarget>(() => ({
    surface: 'dock',
    scope: agentScope,
    scopeId,
    sessionId: activeSessionId,
    composerId: `dock:${scopeId}`,
    contextSnapshot: {
      label: scopeLabel,
      requestContext,
    },
    executionPolicy: agentScope.kind === 'scheduled' ? 'scheduled' : executionMode,
  }), [activeSessionId, agentScope, executionMode, requestContext, scopeId, scopeLabel]);

  useRegisterChatTarget(chatTargetActive ? chatTarget : null, {
    insertNode: mentionsDisabled ? undefined : insertNodeMention,
    insertDomSelection: mentionsDisabled ? undefined : insertDomSelectionMention,
    insertFile: mentionsDisabled ? undefined : insertFileMention,
    insertTab: mentionsDisabled ? undefined : insertTabMention,
    insertText: mentionsDisabled ? undefined : insertText,
    submitDomReview: submitDomReviewComments,
    submitPrompt,
    focus: focusInput,
  });

  const openModelSettingsFromSwitcher = useCallback(() => {
    if (notConfigured) {
      openModelSettingsWithHint();
      return;
    }
    onOpenAppSettings('models');
  }, [notConfigured, onOpenAppSettings, openModelSettingsWithHint]);

  const handleQuickAction = useCallback(async (prompt: string, quickAction?: string) => {
    if (loading || sessionLoading || busyElsewhere || attachmentSendBlocked || sessionError) return false;
    if (notConfigured) {
      openModelSettingsWithHint();
      return false;
    }
    if (!prompt) {
      focusInput();
      return false;
    }

    return submitQuickAction({
      prompt, quickAction, requestContext, attachments, sendMessage, clearInput,
    });
  }, [attachmentSendBlocked, attachments, busyElsewhere, clearInput, focusInput, loading, notConfigured, openModelSettingsWithHint, requestContext, sendMessage, sessionError, sessionLoading]);

  useComposerRequest({
    request: composerRequest,
    focusInput,
    replaceInput,
    submitQuickAction: handleQuickAction,
    onHandled: onComposerRequestHandled,
  });

  // Externally driven roles use the user's CLI, so they need no app provider.
  const handleSubmit = useCallback(async () => {
    if (notConfigured && !isExternalOnlyRoleMessage(input)) {
      openModelSettingsWithHint();
      return false;
    }
    return await submitCurrentInput(requestContext);
  }, [input, notConfigured, openModelSettingsWithHint, requestContext, submitCurrentInput]);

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

  const handleEditUserMessage = useCallback(
    (index: number, newContent: string) => (
      sessionError
        ? Promise.resolve(false)
        : editUserMessage(index, newContent, requestContextRef.current)
    ),
    [editUserMessage, sessionError],
  );

  const handleRegenerate = useCallback(
    (index: number) => (
      sessionError
        ? Promise.resolve(false)
        : regenerateAssistantMessage(index, requestContextRef.current)
    ),
    [regenerateAssistantMessage, sessionError],
  );

  const {
    anchors,
    backEntry,
    onCopyOtherSession: handleCopyOtherSession,
    onJumpAnchor: handleJumpAnchor,
    onLoadSession: handleLoadSessionFromMenu,
    onNewSession: handleNewSessionFromMenu,
    onOpenOriginalSession: handleOpenOriginalSession,
    onSessionBack: handleSessionBack,
    onSessionJump: handleSessionJump,
    setBackStack: setSessionBackStack,
  } = useChatPanelSessionNavigation({
    agentScope,
    allWorkspaces,
    scopeId,
    sessionTitle,
    messages,
    busy: loading || sessionLoading || busyElsewhere,
    switchBlocked: sessionLoading || busyElsewhere,
    focusInput,
    closeSessionMenu,
    handleNewSession,
    handleLoadSession,
    onOpenSessionInScope,
  });
  useStartSkillChat({
    loading: loading || sessionLoading || busyElsewhere,
    clearInput,
    handleNewSession,
    insertSkillMention,
    setSessionBackStack,
    onRegister: onRegisterStartSkillChat,
  });

  const plainGlobal = agentScope.kind === 'global' && !knowledgeMode;

  return {
    chrome: {
        className: 'chat-panel',
        onResizeStart,
        onNewSession: loading || sessionLoading || busyElsewhere ? undefined : () => void handleNewSessionFromMenu(),
        header: <ChatHeader
          sessionMenuOpen={sessionMenuOpen}
          sessionMenuRef={sessionMenuRef}
          sessions={sessions}
          sessionsLoading={sessionsLoading}
          disabled={loading || sessionLoading || busyElsewhere}
          switchDisabled={sessionLoading || busyElsewhere}
          otherSessions={otherSessions}
          scopeLabel={scopeLabel}
          scopeBadge={scopeLabel}
          scopeStoreId={scopeId}
          mobileTitle={chatTargetActive && draftReady && !sessionLoading ? firstUserMessage || sessionTitle : undefined}
          title={firstUserMessage ? <SessionTitle value={firstUserMessage} /> : sessionTitle}
          onToggleSessionMenu={openSessionMenu}
          onCloseSessionMenu={closeSessionMenu}
          onNewSession={handleNewSessionFromMenu}
          onOpenSettings={handleOpenScopeSettings}
          settingsLabel={settingsButtonLabel}
          onOpenPromptSettings={() => onOpenAppSettings('reply-style')}
          onOpenRolesSettings={() => onOpenAppSettings('chat-roles')}
          onLoadSession={handleLoadSessionFromMenu}
          onRenameSession={renameSession}
          onDeleteSession={deleteSession}
          onToggleSessionPinned={toggleSessionPinned}
          onOpenOriginalSession={onOpenSessionInScope ? handleOpenOriginalSession : undefined}
          onCopyOtherSession={scopeWorkspaceId ? handleCopyOtherSession : undefined}
          onOpenFullChat={onOpenSessionInScope && activeSessionId ? () => onOpenSessionInScope(agentScope, activeSessionId, scopeLabel) : undefined}
          onClose={onClose}
          anchors={<ChatAnchors anchors={anchors} onJump={handleJumpAnchor} />}
        />,
        banner: <>
          <ChatConversationStatus
            sessionLoading={sessionLoading}
            hasMessages={messages.length > 0}
            busyElsewhere={busyElsewhere}
            sessionError={sessionError}
            onRetrySession={retrySession}
            conversationError={conversationError}
            disabled={loading || sessionLoading || busyElsewhere}
          />
          {backEntry
            ? <SessionBackBar entry={backEntry} disabled={loading || sessionLoading || busyElsewhere} onBack={() => void handleSessionBack()} />
            : banner}
        </>,
    },
    thread: {
        pendingLabel, messages, loading, agentScope, sessionLoading, workspaceId: scopeId, rootFolder,
        streamingTools, messageTools, collapsedSections, expandedTools, pendingClarify,
        clarificationAnswering, clarificationError, relay, onStopRelay: stopRelay, clarifyInput,
        onClarifyInputChange: setClarifyInput, onAnswerClarification: answerClarification,
        onToggleSection: toggleSection, onToggleToolExpand: toggleToolExpand,
        onAddImageToCanvas: addImageToCanvas, onAddReplyToCanvas: addReplyToCanvas, onNodeFocus,
        conversationKey: conversationSessionId ?? scopeId, anchorSurface: 'dock',
        onEditUserMessage: handleEditUserMessage, onRegenerate: handleRegenerate, onFork: forkMessage,
        onSessionJump: handleSessionJump,
    },
    context: {
        nodes, selectedContext, onRemoveContext,
        onQuickAction: (prompt, quickAction) => { void handleQuickAction(prompt, quickAction); },
        knowledgeMode,
        // Outside knowledge routes the global chat reads like /chat's global scope.
        emptyStateVariant: plainGlobal ? 'global' : undefined,
    },
    composer: {
        inputPlaceholder: agentScope.kind === 'scheduled'
          ? t('scheduled.followUpPlaceholder')
          : plainGlobal ? t('chat.askAnything') : undefined,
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
    chatRoom: { reloadSession: (targetSessionId?: string) => { const sid = targetSessionId && targetSessionId !== workspaceId ? targetSessionId : activeSessionId; return sid ? handleLoadSession(sid, undefined, true) : retrySession(); }, sendMessage: (message: string) => sendMessage(message, requestContext), clearInput },
  };
};
