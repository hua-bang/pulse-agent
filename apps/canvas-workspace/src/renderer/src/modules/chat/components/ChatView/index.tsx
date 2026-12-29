import { useCallback, useMemo, useRef } from 'react';
import './index.css';
import { ChatEmptyState } from './ChatEmptyState';
import { ChatInput } from '../ChatInput';
import { useChatFileDrop } from '../ChatInput/useChatFileDrop';
import { ChatMentionPopup } from '../ChatMentionPopup';
import { ChatMessages } from '../ChatMessages';
import { ChatWorkerOverview } from '../ChatWorkerOverview';
import { ChatWorkerOverviewProvider } from '../ChatWorkerOverview/context';
import { WorkerHistory } from '../ChatWorkerOverview/WorkerHistory';
import { RelayBar } from './RelayBar';
import { useChatShortcuts } from './useChatShortcuts';
import { restoreComposerFocusAfterRender } from '../utils/focusRecovery';
import { McpAppsProvider } from '../../../mcp-apps';
import { useOptionalAppShell } from '../../../../shared/appShell';
import { useI18n } from '../../../../i18n';
import type { ChatViewProps } from './types';

/**
 * Presentational body used by both ChatPanel (narrow right-side panel) and
 * ChatPage (full-screen page). Owns no state; callers pass the result of
 * useChatStream + useChatSessions + useChatComposerInput.
 */
export const ChatView = ({ chrome, thread, context, composer }: ChatViewProps) => {
  const appShell = useOptionalAppShell();
  const { language } = useI18n();
  const { className, header, beforeHeader, banner, onResizeStart, onNewSession, ownsPageFocus } =
    chrome;
  const {
    pendingLabel,
    messages,
    agentScope,
    loading,
    peerStreaming = false,
    sessionLoading = false,
    workspaceId,
    rootFolder,
    streamingTools,
    messageTools,
    collapsedSections,
    expandedTools,
    pendingClarify,
    clarifyInput,
    clarificationAnswering = false,
    clarificationError = null,
    onClarifyInputChange,
    onAnswerClarification,
    relay,
    onStopRelay,
    onToggleSection,
    onToggleToolExpand,
    onAddImageToCanvas,
    onAddReplyToCanvas,
    onNodeFocus,
    onEditUserMessage,
    onRegenerate,
    onFork,
    onSessionJump,
    conversationKey,
    anchorSurface,
  } = thread;
  const {
    nodes,
    selectedContext,
    onRemoveContext,
    onQuickAction,
    emptyState,
    knowledgeMode = false,
    emptyStateVariant,
  } = context;
  const {
    inputPlaceholder,
    input,
    attachments,
    editableRef,
    mentionOpen,
    mentionItems,
    mentionLoading = false,
    mentionIndex,
    onSelectMention,
    onMentionIndexChange,
    onInput,
    onKeyDown,
    onPaste,
    onAttachFiles,
    onInsertFile,
    onRemoveAttachment,
    onRetryAttachment,
    sendDisabled = false,
    interactionDisabled = false,
    runInputDisabled = false,
    onSubmit,
    onQueue,
    queuedInputs,
    steeringInputId,
    onSteerQueued,
    onRemoveQueued,
    onEditQueued,
    onReorderQueued,
    onAbort,
    contextComposer = false,
    modelStatus,
    modelSelection,
    modelLabel,
    onSelectModel,
    onOpenModelSettings,
  } = composer;
  const mcpAppScope = useMemo(
    () => agentScope ?? { kind: 'workspace' as const, workspaceId },
    [agentScope, workspaceId],
  );
  const hasMessages =
    messages.length > 0 || loading || peerStreaming || sessionLoading || Boolean(pendingLabel);
  const rootRef = useRef<HTMLDivElement>(null);
  const handleStageError = useCallback(
    (fileName: string, message: string) => {
      appShell?.notify({
        tone: 'error',
        title: language === 'zh' ? `无法导入文件：${fileName}` : `Could not attach ${fileName}`,
        description: message,
      });
    },
    [appShell, language],
  );
  const viewFileDrop = useChatFileDrop({
    disabled: interactionDisabled || sessionLoading,
    onAttachFiles,
    onInsertFile,
    scopeId: workspaceId,
    onStageError: handleStageError,
  });
  const handleRejectApproval = useCallback(() => {
    void onAnswerClarification('No');
  }, [onAnswerClarification]);
  const handleShortcutKeyDown = useChatShortcuts({
    rootRef,
    editableRef,
    running: loading,
    onAbort,
    onRejectApproval:
      pendingClarify?.kind === 'approval' && !clarificationAnswering && !interactionDisabled
        ? handleRejectApproval
        : undefined,
    onNewSession,
    composerDisabled: interactionDisabled || sessionLoading,
    ownsPageFocus,
  });
  const runRecoveryAction = useCallback(
    async (action: () => Promise<boolean | void> | boolean | void) => {
      const trigger = document.activeElement;
      const result = await action();
      const succeeded = result !== false;
      if (succeeded) {
        restoreComposerFocusAfterRender(() => editableRef.current?.focus(), trigger);
      }
      return succeeded;
    },
    [editableRef],
  );
  const handleEditUserMessage = useCallback(
    (index: number, newContent: string) =>
      runRecoveryAction(() => onEditUserMessage?.(index, newContent)),
    [onEditUserMessage, runRecoveryAction],
  );
  const handleRegenerate = useCallback(
    (index: number) => runRecoveryAction(() => onRegenerate?.(index)),
    [onRegenerate, runRecoveryAction],
  );

  const handleFork = useCallback(
    (index: number) => runRecoveryAction(() => onFork?.(index)),
    [onFork, runRecoveryAction],
  );

  const handleMentionNavigate = useCallback((chip: HTMLElement) => {
    const filePath = chip.dataset.filePath;
    if (filePath) {
      void window.canvasWorkspace.file.openInVSCode(filePath);
      return;
    }
    const nodeId = chip.dataset.nodeId;
    if (nodeId) onNodeFocus?.(nodeId);
  }, [onNodeFocus]);

  return (
    <div
      ref={rootRef}
      className={`${className ?? 'chat-view'}${viewFileDrop.active ? ' chat-view--file-drop' : ''}`}
      onKeyDown={handleShortcutKeyDown}
      onDragOver={viewFileDrop.onDragOver}
      onDragLeave={viewFileDrop.onDragLeave}
      onDropCapture={viewFileDrop.clear}
      onDrop={viewFileDrop.onDrop}
    >
      {viewFileDrop.active && (
        <div className="chat-view-drop-overlay" aria-hidden="true">
          <div className="chat-view-drop-overlay-pill">
            {language === 'zh' ? '松开以添加文件到对话' : 'Drop files to attach to chat'}
          </div>
        </div>
      )}
      {onResizeStart && <div className="chat-panel-resize" onMouseDown={onResizeStart} />}
      {beforeHeader}
      {header}
      {banner}
      {hasMessages ? (
        <ChatWorkerOverviewProvider
          key={JSON.stringify([workspaceId, conversationKey])}
          rootRef={rootRef}
          conversationKey={conversationKey}
          historyManaged
        >
          {!sessionLoading && (
            <WorkerHistory
              conversationKey={conversationKey}
              messages={messages}
              messageTools={messageTools}
              streamingTools={streamingTools}
              workspaceId={workspaceId}
            />
          )}
          <ChatWorkerOverview />
          <McpAppsProvider scope={mcpAppScope}>
            <ChatMessages
              messages={messages}
              loading={loading}
              peerStreaming={peerStreaming}
              sessionLoading={sessionLoading}
              nodes={nodes}
              workspaceId={workspaceId}
              rootFolder={rootFolder}
              streamingTools={streamingTools}
              messageTools={messageTools}
              collapsedSections={collapsedSections}
              expandedTools={expandedTools}
              pendingClarify={pendingClarify}
              clarifyInput={clarifyInput}
              clarificationAnswering={clarificationAnswering}
              interactionDisabled={interactionDisabled || sessionLoading}
              clarificationError={clarificationError}
              onClarifyInputChange={onClarifyInputChange}
              onAnswerClarification={onAnswerClarification}
              onToggleSection={onToggleSection}
              onToggleToolExpand={onToggleToolExpand}
              onAddImageToCanvas={onAddImageToCanvas}
              onAddReplyToCanvas={onAddReplyToCanvas}
              onNodeFocus={onNodeFocus}
              onEditUserMessage={onEditUserMessage ? handleEditUserMessage : undefined}
              onRegenerate={onRegenerate ? handleRegenerate : undefined}
              onFork={onFork ? handleFork : undefined}
              onSessionJump={onSessionJump}
              pendingLabel={pendingLabel}
              conversationKey={conversationKey}
              anchorSurface={anchorSurface}
            />
          </McpAppsProvider>
        </ChatWorkerOverviewProvider>
      ) : emptyState !== undefined ? (
        emptyState
      ) : (
        <ChatEmptyState
          selectedCount={selectedContext?.length ?? 0}
          onQuickAction={onQuickAction}
          variant={emptyStateVariant ?? (knowledgeMode ? 'knowledge' : 'canvas')}
        />
      )}
      {relay && relay.total > 1 && onStopRelay && <RelayBar relay={relay} onStop={onStopRelay} />}
      <ChatInput key={JSON.stringify(["input",workspaceId,conversationKey])}
        composerAccessory={chrome.composerAccessory}
        loading={loading}
        input={input}
        attachments={attachments}
        selectedContext={selectedContext}
        onRemoveContext={onRemoveContext}
        contextComposer={contextComposer}
        knowledgeMode={knowledgeMode}
        placeholder={inputPlaceholder}
        modelStatus={modelStatus}
        modelSelection={modelSelection}
        modelLabel={modelLabel}
        onSelectModel={onSelectModel}
        onOpenModelSettings={onOpenModelSettings}
        onMentionNavigate={handleMentionNavigate}
        editableRef={editableRef}
        mentionOpen={mentionOpen}
        mentionIndex={mentionLoading || mentionItems.length === 0 ? -1 : mentionIndex}
        mentionPopup={
          mentionOpen ? (
            <ChatMentionPopup
              mentionItems={mentionItems}
              mentionIndex={mentionIndex}
              isLoading={mentionLoading}
              onSelectMention={onSelectMention}
              onMentionIndexChange={onMentionIndexChange}
            />
          ) : undefined
        }
        onInput={onInput}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        onAttachFiles={onAttachFiles}
        onInsertFile={onInsertFile}
        scopeId={workspaceId}
        onStageError={handleStageError}
        onRemoveAttachment={onRemoveAttachment}
        onRetryAttachment={onRetryAttachment}
        sendDisabled={sendDisabled || sessionLoading}
        interactionDisabled={interactionDisabled || sessionLoading}
        runInputDisabled={runInputDisabled}
        onSend={onSubmit}
        onQueue={onQueue}
        queuedInputs={queuedInputs}
        steeringInputId={steeringInputId}
        onSteerQueued={onSteerQueued}
        onRemoveQueued={onRemoveQueued}
        onEditQueued={onEditQueued}
        onReorderQueued={onReorderQueued}
        onAbort={onAbort}
      />
    </div>
  );
};
