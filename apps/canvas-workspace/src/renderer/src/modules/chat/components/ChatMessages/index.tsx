import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import './index.css';
import type { AgentChatMessage, CanvasNode } from '../../../../types';
import { BotAvatarIcon } from '../../../../components/icons';
import { ChatMessage } from '../ChatMessage';
import { ChatActivityStatus, ChatCompactionContext, ChatTurnBusyContext } from './ChatActivityStatus';
import { ChatThreadSkeleton } from './ChatThreadSkeleton';
import type { PendingClarification, ToolCallStatus } from '../../../../types';
import { buildAnchorElementId } from '../utils/anchors';
import { useI18n } from '../../../../i18n';
import { ChatClarificationCard } from './ChatClarificationCard';
import { ChatInterruptedTurn } from './ChatInterruptedTurn';
import { useChatMessagesController } from './useChatMessagesController';
import { useStableRowHandlers } from './useStableRowHandlers';
import { countLaterMessages } from '../../runtime/useConversationRecovery';
import { useConversationCompactingSince } from '../../runtime/conversationCompaction';
import {
  loadEarlierRemoteHistory,
  useRemoteHistoryWindow,
} from '../../sessions/remoteHistoryWindow';
import { askedNodeIds, type AddReplyToCanvas } from '../../runtime/useAddReplyToCanvas';

interface ChatMessagesProps {
  messages: AgentChatMessage[];
  loading: boolean;
  /** True when a peer's turn or queued turn is active in a shared room while this client is not locally loading. */
  peerStreaming?: boolean;
  nodes?: CanvasNode[];
  workspaceId: string;
  rootFolder?: string;
  streamingTools: ToolCallStatus[];
  messageTools: Map<number, ToolCallStatus[]>;
  collapsedSections: Set<number>;
  expandedTools: Set<number>;
  pendingClarify: PendingClarification | null;
  clarifyInput: string;
  clarificationAnswering?: boolean;
  interactionDisabled?: boolean;
  clarificationError?: string | null;
  onClarifyInputChange: (value: string) => void;
  onAnswerClarification: (answerOverride?: string) => Promise<void>;
  onToggleSection: (messageIndex: number) => void;
  onToggleToolExpand: (toolId: number) => void;
  onAddImageToCanvas?: (imagePath: string, title?: string) => Promise<void> | void;
  /** Keep an assistant reply on the canvas as a note; absent hides the action. */
  onAddReplyToCanvas?: AddReplyToCanvas;
  onNodeFocus?: (nodeId: string) => void;
  onEditUserMessage?: (index: number, newContent: string) => Promise<boolean> | void;
  onRegenerate?: (index: number) => Promise<boolean> | void;
  onFork?: (index: number) => Promise<boolean> | void;
  onSessionJump?: (sessionId: string, workspaceId: string, messageIndex?: number) => void;
  pendingLabel?: string;
  /**
   * True while THIS conversation's messages are being fetched. Existing
   * content remains as a quiet transition surface; an empty thread only shows
   * its skeleton after a short delay, avoiding a one-frame flash on fast IPC.
   */
  sessionLoading?: boolean;
  /** Stable session identity used to retain this conversation's reading position. */
  conversationKey?: string;
  /** Optional surface qualifier ('page' | 'dock') so anchor DOM IDs stay unique. */
  anchorSurface?: string;
}

const INITIAL_VISIBLE_MESSAGES = 40;
const LOAD_EARLIER_STEP = 40;

const LoadingPlaceholder = ({ label, startedAt }: { label?: string; startedAt?: number }) => (
  <div className="chat-message chat-message-assistant" aria-hidden="true">
    <div className="chat-message-avatar">
      <BotAvatarIcon size={18} />
    </div>
    <div className="chat-message-body">
      {label ? (
        <div className="chat-loading">
          <div className="chat-loading-dot" />
          <div className="chat-loading-dot" />
          <div className="chat-loading-dot" />
          <span className="chat-loading-label">{label}</span>
        </div>
      ) : <ChatActivityStatus tools={[]} startedAt={startedAt} />}
    </div>
  </div>
);

const handleMessageKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const target = event.target as HTMLElement | null;
  const chip = target?.closest<HTMLElement>('.chat-mention-chip--clickable');
  if (!chip) return;
  event.preventDefault();
  chip.click();
};

export const ChatMessages = memo(({
  messages,
  loading,
  peerStreaming = false,
  nodes,
  workspaceId,
  rootFolder,
  streamingTools,
  messageTools,
  collapsedSections,
  expandedTools,
  pendingClarify,
  clarifyInput,
  clarificationAnswering = false,
  interactionDisabled = false,
  clarificationError = null,
  onClarifyInputChange,
  onAnswerClarification,
  onToggleSection,
  onToggleToolExpand,
  onAddImageToCanvas,
  onAddReplyToCanvas,
  onNodeFocus,
  onEditUserMessage,
  onRegenerate,
  onFork,
  onSessionJump,
  pendingLabel,
  sessionLoading = false,
  conversationKey,
  anchorSurface,
}: ChatMessagesProps) => {
  const { t } = useI18n();
  const effectiveLoading = loading || peerStreaming;
  const {
    atBottom,
    containerRef,
    handleMessageClick,
    handleScroll,
    messagesEndRef,
    scrollToLatest,
    skeletonVisible,
    tabNavigationFeedback,
    turnAnnouncement,
  } = useChatMessagesController({
    messages,
    loading: effectiveLoading,
    streamingTools,
    pendingClarify,
    pendingLabel,
    sessionLoading,
    conversationKey,
    interactionDisabled,
    onSessionJump,
    onNodeFocus,
  });
  const rowHandlers = useStableRowHandlers({
    onToggleSection,
    onToggleToolExpand,
    onAddImageToCanvas,
    // A reply note connects to the nodes its question referenced.
    onAddReplyToCanvas: onAddReplyToCanvas
      ? (content: string, messageIndex: number) => onAddReplyToCanvas(content, {
        sourceNodeIds: askedNodeIds(messages, messageIndex),
      })
      : undefined,
    onEditUserMessage,
    onRegenerate,
    onFork,
    onSessionJump,
  });
  const compactingSince = useConversationCompactingSince(conversationKey);
  const hasStreamingAssistantMessage = effectiveLoading
    && messages.length > 0
    && messages[messages.length - 1].role === 'assistant';
  const latestUserMessageIndex = messages.reduce(
    (latest, message, index) => (message.role === 'user' ? index : latest),
    -1,
  );
  const lastMessage = messages[messages.length - 1];
  const isTrailingWorkerEvent = lastMessage?.role === 'user'
    && lastMessage.content.startsWith('[Worker Event]');
  const replyMissing = !effectiveLoading
    && !sessionLoading
    && !pendingLabel
    && !pendingClarify
    && !isTrailingWorkerEvent
    && latestUserMessageIndex >= 0
    && latestUserMessageIndex === messages.length - 1;
  // Rows ask for the count only when a recovery action needs it, so appending
  // a turn does not change props on every older (memoized) row.
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const getLaterMessageCount = useCallback(
    (index: number) => countLaterMessages(messagesRef.current, index),
    [],
  );
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE_MESSAGES);
  const pendingPrependScrollHeightRef = useRef<number | null>(null);
  const remoteWindow = useRemoteHistoryWindow(conversationKey);
  useEffect(() => {
    setVisibleCount(INITIAL_VISIBLE_MESSAGES);
    pendingPrependScrollHeightRef.current = null;
  }, [conversationKey]);
  const startIndex = Math.max(0, messages.length - visibleCount);
  const visibleMessages = startIndex > 0 ? messages.slice(startIndex) : messages;
  const totalEarlierCount = startIndex + (remoteWindow?.hasMore ? remoteWindow.firstPosition : 0);
  const handleShowEarlier = useCallback(() => {
    const element = containerRef.current;
    if (element) {
      pendingPrependScrollHeightRef.current = element.scrollHeight;
    }
    if (startIndex > 0) {
      setVisibleCount((prev) => prev + LOAD_EARLIER_STEP);
      return;
    }
    if (conversationKey && remoteWindow?.hasMore) {
      void loadEarlierRemoteHistory(conversationKey, LOAD_EARLIER_STEP).then((added) => {
        if (added > 0) {
          setVisibleCount((prev) => prev + added);
        } else {
          pendingPrependScrollHeightRef.current = null;
        }
      });
    }
  }, [containerRef, conversationKey, remoteWindow?.hasMore, startIndex]);
  useLayoutEffect(() => {
    const prevHeight = pendingPrependScrollHeightRef.current;
    const element = containerRef.current;
    if (prevHeight === null || !element) return;
    pendingPrependScrollHeightRef.current = null;
    const delta = element.scrollHeight - prevHeight;
    if (delta > 0) {
      element.scrollTop += delta;
    }
  }, [containerRef, visibleCount, messages.length]);
  const turnBusy = effectiveLoading || sessionLoading || interactionDisabled;
  return (
    <ChatTurnBusyContext.Provider value={turnBusy}>
      <ChatCompactionContext.Provider value={loading ? compactingSince : null}>
        <div className="chat-messages-wrap">
          {tabNavigationFeedback && (
            <div
              className="chat-tab-navigation-feedback"
              data-tone={tabNavigationFeedback.tone}
              role="status"
              aria-live="polite"
            >
              {tabNavigationFeedback.message}
            </div>
          )}
          <span
            className="chat-turn-status"
            role="status"
            aria-live="polite"
            aria-atomic="true"
          >
            {turnAnnouncement}
          </span>
          <div className="chat-messages-viewport">
            <div
              ref={containerRef}
              className={`chat-messages${effectiveLoading ? ' chat-messages--loading' : ''}${sessionLoading ? ' chat-messages--session-loading' : ''}`}
              onClick={handleMessageClick}
              onKeyDown={handleMessageKeyDown}
              onScroll={handleScroll}
              role="log"
              aria-label={t('chat.conversationMessages')}
              aria-live="polite"
              aria-relevant="additions"
              aria-busy={sessionLoading || undefined}
            >
              {skeletonVisible ? <ChatThreadSkeleton /> : <>
              {totalEarlierCount > 0 && (
                <button
                  type="button"
                  className="chat-load-earlier"
                  disabled={Boolean(remoteWindow?.loading)}
                  onClick={handleShowEarlier}
                >
                  {t('chat.showEarlierMessages', { count: totalEarlierCount })}
                </button>
              )}
              {visibleMessages.map((message, offset) => {
                const index = startIndex + offset;
                const isStreaming = effectiveLoading && message.role === 'assistant' && index === messages.length - 1;
                const tools = isStreaming
                  ? (loading ? streamingTools : message.toolCalls)
                  : (messageTools.get(index) ?? message.toolCalls);
                return (
                  <ChatMessage
                    key={conversationKey ? `${conversationKey}:${index}` : index}
                    index={index}
                    message={message}
                    isStreaming={isStreaming}
                    loading={isStreaming ? turnBusy : false}
                    tools={tools}
                    collapsed={collapsedSections.has(index)}
                    expandedTools={expandedTools}
                    nodes={nodes}
                    workspaceId={workspaceId}
                    rootFolder={rootFolder}
                    onToggleSection={rowHandlers.onToggleSection}
                    onToggleToolExpand={rowHandlers.onToggleToolExpand}
                    onAddImageToCanvas={rowHandlers.onAddImageToCanvas}
                    onAddReplyToCanvas={rowHandlers.onAddReplyToCanvas}
                    anchorId={buildAnchorElementId(workspaceId, index, anchorSurface)}
                    onEditUserMessage={rowHandlers.onEditUserMessage}
                    onRegenerate={rowHandlers.onRegenerate}
                    onFork={rowHandlers.onFork}
                    hideStoppedOutcome={message.turnStatus === 'stopped' && index < latestUserMessageIndex}
                    hasLaterTurns={index < latestUserMessageIndex}
                    getLaterMessageCount={getLaterMessageCount}
                    turnStartedAt={isStreaming ? messages[latestUserMessageIndex]?.timestamp : undefined}
                    onSessionJump={rowHandlers.onSessionJump}
                  />
                );
              })}
              {replyMissing && (
                <ChatInterruptedTurn
                  userIndex={latestUserMessageIndex}
                  onRetry={interactionDisabled ? undefined : rowHandlers.onRegenerate}
                />
              )}
              {(effectiveLoading || pendingLabel) && !hasStreamingAssistantMessage && (
                <LoadingPlaceholder label={pendingLabel} startedAt={messages[messages.length - 1]?.timestamp} />
              )}
              </>}
              <div ref={messagesEndRef} />
            </div>
            {!atBottom && messages.length > 0 && !sessionLoading && (
              <button
                type="button"
                className="chat-jump-latest"
                onClick={() => scrollToLatest('smooth')}
                aria-label={t('chat.jumpToLatest')}
              >
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
                  <path d="M8 3v9.5M8 12.5L4.5 9M8 12.5L11.5 9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                {t('chat.jumpToLatest')}
              </button>
            )}
          </div>
          {/* Docked outside the scroller so it stays put while history scrolls. */}
          {pendingClarify && !skeletonVisible && (
            <div className="chat-clarify-dock">
              <ChatClarificationCard
                pendingClarify={pendingClarify}
                clarifyInput={clarifyInput}
                answering={clarificationAnswering}
                disabled={sessionLoading}
                error={clarificationError}
                onInputChange={onClarifyInputChange}
                onAnswer={onAnswerClarification}
              />
            </div>
          )}
        </div>
      </ChatCompactionContext.Provider>
    </ChatTurnBusyContext.Provider>
  );
});
