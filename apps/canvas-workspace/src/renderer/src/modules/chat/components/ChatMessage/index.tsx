import { memo, useCallback, useContext } from 'react';
import { useChatRenderTiming } from '../../runtime/useChatRenderTiming';
import './index.css';
import { OrderedChatContent } from './OrderedChatContent';
import { StreamingMarkdown } from './StreamingMarkdown';
import type { AgentChatMessage, CanvasNode, ToolCallStatus } from '../../../../types';
import { toFileUrl } from '../../../../utils/fileUrl';
import { BotAvatarIcon } from '../../../../components/icons';
import { roleColorSoft } from '../../../../utils/roleColors';
import { ChatActivityStatus, ChatCompactionContext } from '../ChatMessages/ChatActivityStatus';
import { ChatImageLightbox } from '../ChatImageLightbox';
import { PluginChatCardForMessage } from '../../../../../../plugins/renderer';
import { ChatTurnOutcome } from './ChatTurnMeta';
import { ChatMessageToolbar } from './ChatMessageToolbar';
import { useChatMessageController, type GeneratedChatImage } from './useChatMessageController';
import { ChatMessageToolResults } from './ChatMessageToolResults';
import { MarkdownContent } from './MarkdownContent';
import { ChatMessageEditor } from './ChatMessageEditor';
import { ChatRecoveryConfirm } from './ChatRecoveryConfirm';
import { selectedTextWithin } from '../../runtime/useAddReplyToCanvas';
import { peerToneForName, useSelfSenderName } from '../../../../shared/remotePresence';
import { getNodeDisplayLabel } from '../../../../utils/nodeLabel';

const EMPTY_GENERATED_IMAGES: GeneratedChatImage[] = [];
const EMPTY_IMAGE_INDICES: number[] = [];

interface ChatMessageProps {
  message: AgentChatMessage;
  /** Index in the parent's `messages` array — used by edit / regenerate. */
  index: number;
  isStreaming: boolean;
  loading: boolean;
  tools?: ToolCallStatus[];
  collapsed: boolean;
  expandedTools: Set<number>;
  nodes?: CanvasNode[];
  workspaceId: string;
  rootFolder?: string;
  /** Called with this message's index, so the list can pass one stable handler. */
  onToggleSection: (index: number) => void;
  onToggleToolExpand: (toolId: number) => void;
  onAddImageToCanvas?: (imagePath: string, title?: string) => Promise<void> | void;
  /**
   * Keep an assistant reply, or the text selected in it, on the canvas as a
   * note; absent hides the action.
   */
  onAddReplyToCanvas?: (content: string, messageIndex: number) => void;
  /** DOM id used by ChatAnchors to scroll this message into view. */
  anchorId?: string;
  /** Replace this user message with `newContent` and re-run the turn. */
  onEditUserMessage?: (index: number, newContent: string) => Promise<boolean> | void;
  /** Re-run the user turn that produced this assistant message. */
  onRegenerate?: (index: number) => Promise<boolean> | void;
  onFork?: (index: number) => Promise<boolean> | void;
  /** Old stopped turns become transcript history once a later user turn exists. */
  hideStoppedOutcome?: boolean;
  /** A later user turn exists: edit/regenerate here would remove later messages. */
  hasLaterTurns?: boolean;
  /** Count the messages a recovery action at this index would remove. */
  getLaterMessageCount?: (index: number) => number;
  /** Start of the current user turn, used for the overall Working timer. */
  turnStartedAt?: number;
  /** Jump to a session/message from a session_search result chip. */
  onSessionJump?: (sessionId: string, workspaceId: string, messageIndex?: number) => void;
}

const ChatMessageView = ({
  message,
  index,
  isStreaming,
  loading,
  tools,
  collapsed,
  expandedTools,
  nodes,
  workspaceId,
  rootFolder,
  onToggleSection,
  onToggleToolExpand,
  onAddImageToCanvas,
  onAddReplyToCanvas,
  anchorId,
  onEditUserMessage,
  onRegenerate,
  onFork,
  hideStoppedOutcome = false,
  hasLaterTurns = false,
  getLaterMessageCount,
  turnStartedAt,
  onSessionJump,
}: ChatMessageProps) => {
  useChatRenderTiming(message, isStreaming);
  const {
    absoluteTime,
    assistantHtml,
    renderAssistantStreaming,
    attachmentCount,
    bodyRef,
    canEdit,
    canRecoverTurn,
    canRegenerate,
    confirmRegenerateVisible,
    editValue,
    generatedImages,
    handleCancelEdit,
    handleCancelRegenerate,
    handleConfirmRegenerate,
    handleEditKeyDown,
    handleImageError,
    handleImageKeyOpen,
    handleRegenerate,
    handleSaveEdit,
    handleStartEdit,
    isEditing,
    laterMessageCount,
    lightboxImages,
    lightboxIndex,
    liveToolDetailsOpen,
    relativeTime,
    setEditValue,
    setLightboxIndex,
    setLiveToolDetailsOpen,
    showCopyToolbar,
    speakerLabel,
    userHtml,
  } = useChatMessageController({
    message,
    index,
    isStreaming,
    loading,
    tools,
    nodes,
    rootFolder,
    onEditUserMessage,
    onRegenerate,
    hasLaterTurns,
    getLaterMessageCount,
  });
  const canAddToCanvas = Boolean(onAddReplyToCanvas)
    && message.role === 'assistant'
    && !isStreaming
    && message.content.trim().length > 0;
  const showActivity = message.role === 'assistant' && isStreaming && !message.content;
  // A compaction can start after answer text, so it brings the status row back.
  const compacting = useContext(ChatCompactionContext) !== null;
  const showActivityStatus = showActivity || (message.role === 'assistant' && isStreaming && compacting);
  const toggleSection = useCallback(() => onToggleSection(index), [index, onToggleSection]);
  const hasContentBlocks = Boolean(message.contentBlocks);
  const renderTools = useCallback((
    groupTools: ToolCallStatus[],
    groupCollapsed: boolean,
    toggleGroup: () => void,
    steps?: import('../../../../../../shared/chat-content-blocks').ChatProcessStep[],
  ) => {
    const groupImages = generatedImages.length > 0
      ? generatedImages.filter(image => groupTools.some(tool => image.key === `generated-${tool.id}`))
      : EMPTY_GENERATED_IMAGES;
    const groupImageIndices = generatedImages.length > 0
      ? generatedImages.flatMap((image, imageIndex) =>
        groupTools.some(tool => image.key === `generated-${tool.id}`) ? [imageIndex] : [])
      : EMPTY_IMAGE_INDICES;
    return (
      <ChatMessageToolResults
        tools={groupTools}
        steps={steps}
        collapsed={showActivity ? false : groupCollapsed}
        expandedTools={expandedTools}
        loading={showActivity || (!hasContentBlocks && loading)}
        isStreaming={isStreaming}
        liveToolDetailsOpen={showActivity || !hasContentBlocks ? liveToolDetailsOpen : !groupCollapsed}
        onToggleSection={toggleGroup}
        onToggleToolExpand={onToggleToolExpand}
        onSessionJump={onSessionJump}
        workspaceId={workspaceId}
        messageTimestamp={message.timestamp}
        messageIndex={index}
        generatedImages={groupImages}
        generatedImageIndices={groupImageIndices}
        attachmentCount={attachmentCount}
        setLightboxIndex={setLightboxIndex}
        onAddImageToCanvas={onAddImageToCanvas}
      />
    );
  }, [
    attachmentCount,
    expandedTools,
    generatedImages,
    hasContentBlocks,
    index,
    isStreaming,
    liveToolDetailsOpen,
    loading,
    message.timestamp,
    onAddImageToCanvas,
    onSessionJump,
    onToggleToolExpand,
    setLightboxIndex,
    showActivity,
    workspaceId,
  ]);
  const selfSenderName = useSelfSenderName(workspaceId);
  const isPeerUser = message.role === 'user'
    && Boolean(
      message.senderName
      && selfSenderName
      && message.senderName.trim().toLowerCase() !== selfSenderName.trim().toLowerCase(),
    );
  if (message.role === 'user' && message.content.startsWith('[Worker Event]')) {
    const workerTitle = message.content.match(/\("([^"]+)"/)?.[1];
    return (
      <div className="chat-message-worker-event" id={anchorId} role="status">
        <span className="chat-message-worker-event__dot" aria-hidden="true" />
        <span className="chat-message-worker-event__text">
          {workerTitle ? `Worker「${workerTitle}」已完成 · 自动汇报` : 'Worker 已完成 · 自动汇报'}
        </span>
      </div>
    );
  }
  return (
    <div
      className={`chat-message chat-message-${message.role}${isPeerUser ? ' chat-message-peer' : ''}`}
      id={anchorId}
      role="article"
      aria-label={speakerLabel}
      aria-live={isStreaming ? 'off' : undefined}
    >
    {message.role === 'assistant' && (
      <div
        className={`chat-message-avatar${message.speakerRoleName ? ' chat-message-avatar--role' : ''}`}
        style={message.speakerRoleName && message.speakerRoleColor
          ? { color: message.speakerRoleColor, background: roleColorSoft(message.speakerRoleColor) }
          : undefined}
      >
        {message.speakerRoleName ? message.speakerRoleName.slice(0, 1) : <BotAvatarIcon size={20} />}
      </div>
    )}
    {isPeerUser && message.senderName && (
      <div
        className={`chat-message-peer-avatar chat-message-peer-avatar--${peerToneForName(message.senderName)}`}
        aria-hidden="true"
      >
        {Array.from(message.senderName.trim())[0]?.toUpperCase() ?? '?'}
      </div>
    )}
    <div className="chat-message-body">
      {isPeerUser && message.senderName && (
        <span className="chat-message-sender">{message.senderName}</span>
      )}
      {message.role === 'assistant' && message.speakerRoleName && (
        <span
          className="chat-message-speaker"
          style={message.speakerRoleColor
            ? { color: message.speakerRoleColor, background: roleColorSoft(message.speakerRoleColor) }
            : undefined}
        >
          <span className="chat-message-speaker-dot" />
          {message.speakerRoleName}
        </span>
      )}
      {message.attachments && message.attachments.length > 0 && (
        <div className="chat-message-images">
          {message.attachments.map((attachment, attachmentIndex) => (
            <figure key={attachment.id} className="chat-message-image-card">
              <img
                src={toFileUrl(attachment.path)}
                alt={attachment.fileName ?? 'image'}
                loading="lazy"
                decoding="async"
                className="chat-image-clickable"
                role="button"
                tabIndex={0}
                onClick={() => setLightboxIndex(attachmentIndex)}
                onKeyDown={(event) => handleImageKeyOpen(event, attachmentIndex)}
                onError={handleImageError}
              />
              {attachment.fileName && <figcaption>{attachment.fileName}</figcaption>}
            </figure>
          ))}
        </div>
      )}
      {showActivityStatus && (
        <ChatActivityStatus
          tools={tools ?? []}
          startedAt={turnStartedAt}
          detailsExpanded={liveToolDetailsOpen}
          onToggleDetails={() => setLiveToolDetailsOpen(current => !current)}
        />
      )}
      {message.role === 'assistant' && !message.contentBlocks && tools && tools.length > 0 && (
        renderTools(tools, collapsed, toggleSection)
      )}
      {message.role === 'assistant' ? (
        message.contentBlocks ? (
          <OrderedChatContent
            blocks={message.contentBlocks}
            tools={tools ?? []}
            streaming={isStreaming}
            nodes={nodes}
            rootFolder={rootFolder}
            renderTools={renderTools}
          />
        ) : isStreaming ? (
          message.content ? (
            <StreamingMarkdown text={message.content} render={renderAssistantStreaming} />
          ) : null
        ) : (
          <MarkdownContent imagePreview bodyRef={bodyRef} html={assistantHtml} />
        )
      ) : isEditing ? (
        <ChatMessageEditor
          value={editValue}
          laterMessageCount={laterMessageCount}
          onChange={setEditValue}
          onKeyDown={handleEditKeyDown}
          onCancel={handleCancelEdit}
          onSave={() => void handleSaveEdit()}
        />
      ) : (
        <MarkdownContent imagePreview bodyRef={bodyRef} html={userHtml} />
      )}
      {message.role === 'assistant' && !isStreaming && !(hideStoppedOutcome && message.turnStatus === 'stopped') && (
        <ChatTurnOutcome
          status={message.turnStatus}
          errorDetails={message.errorDetails}
          failureKind={message.failureKind}
          retryable={message.retryable}
          onRetry={canRecoverTurn ? handleRegenerate : undefined}
        />
      )}
      {message.role === 'assistant'
        && !isStreaming
        && !message.content.trim()
        && !message.attachments?.length
        && (!message.turnStatus || (hideStoppedOutcome && message.turnStatus === 'stopped')) && (
        <div className="chat-message-empty-note" role="status">
          {message.turnStatus === 'stopped'
            ? 'Stopped'
            : tools && tools.length > 0
              ? 'Finished steps without a text summary.'
              : 'No response.'}
        </div>
      )}
      <PluginChatCardForMessage message={isStreaming ? { ...message, runId: undefined } : message} />
      {confirmRegenerateVisible && (
        <ChatRecoveryConfirm
          count={laterMessageCount}
          onConfirm={handleConfirmRegenerate}
          onCancel={handleCancelRegenerate}
          onFork={onFork && message.role === 'assistant'
            ? () => {
              handleCancelRegenerate();
              void onFork(index);
            }
            : undefined}
        />
      )}
      {!isEditing && !confirmRegenerateVisible && (
        <ChatMessageToolbar
          content={message.content}
          timestamp={message.timestamp}
          relativeTime={relativeTime}
          absoluteTime={absoluteTime}
          isStreaming={isStreaming}
          showCopy={showCopyToolbar}
          onEdit={canEdit ? handleStartEdit : undefined}
          onRegenerate={canRegenerate ? handleRegenerate : undefined}
          onFork={onFork && message.role === 'assistant' && !loading && !isStreaming
            ? () => onFork(index) : undefined}
          onAddToCanvas={canAddToCanvas
            ? () => onAddReplyToCanvas?.(selectedTextWithin(bodyRef.current) || message.content, index)
            : undefined}
        />
      )}
    </div>
    {lightboxIndex !== null && lightboxImages[lightboxIndex] && (
      <ChatImageLightbox
        images={lightboxImages}
        startIndex={lightboxIndex}
        onClose={() => setLightboxIndex(null)}
      />
    )}
  </div>
  );
};

const hasExpandedToolChange = (
  prevTools: ChatMessageProps['tools'],
  nextTools: ChatMessageProps['tools'],
  prevExpanded: ReadonlySet<number>,
  nextExpanded: ReadonlySet<number>,
): boolean => {
  if (prevExpanded === nextExpanded) return false;
  const tools = nextTools ?? prevTools;
  if (!tools || tools.length === 0) return false;
  for (const tool of tools) {
    if (prevExpanded.has(tool.id) !== nextExpanded.has(tool.id)) return true;
  }
  return false;
};

const messageHasNodeMentionMarker = (message: AgentChatMessage): boolean => (
  message.content.includes('@[')
  || Boolean(message.contentBlocks?.some(
    (block) => block.type === 'text' && block.text.includes('@['),
  ))
);

const haveNodeMentionTargetsChanged = (
  prevNodes: CanvasNode[] | undefined,
  nextNodes: CanvasNode[] | undefined,
): boolean => {
  if (prevNodes === nextNodes) return false;
  if (!prevNodes || !nextNodes || prevNodes.length !== nextNodes.length) return true;
  for (let index = 0; index < prevNodes.length; index += 1) {
    const prevNode = prevNodes[index]!;
    const nextNode = nextNodes[index]!;
    if (
      prevNode !== nextNode
      && (
        prevNode.id !== nextNode.id
        || prevNode.type !== nextNode.type
        || prevNode.title !== nextNode.title
        || getNodeDisplayLabel(prevNode) !== getNodeDisplayLabel(nextNode)
      )
    ) {
      return true;
    }
  }
  return false;
};

/**
 * Long threads mount every message; memoized rows keep composer keystrokes,
 * turn start/end busy transitions, unrelated tool toggles, and canvas node drags
 * from re-rendering historical rows.
 */
export const ChatMessage = memo(ChatMessageView, (prev, next) => {
  if (
    prev.index !== next.index
    || prev.message !== next.message
    || prev.isStreaming !== next.isStreaming
    || prev.loading !== next.loading
    || prev.tools !== next.tools
    || prev.collapsed !== next.collapsed
    || prev.workspaceId !== next.workspaceId
    || prev.rootFolder !== next.rootFolder
    || prev.anchorId !== next.anchorId
    || prev.hideStoppedOutcome !== next.hideStoppedOutcome
    || prev.hasLaterTurns !== next.hasLaterTurns
    || prev.turnStartedAt !== next.turnStartedAt
    || prev.onToggleSection !== next.onToggleSection
    || prev.onToggleToolExpand !== next.onToggleToolExpand
    || prev.onAddImageToCanvas !== next.onAddImageToCanvas
    || prev.onAddReplyToCanvas !== next.onAddReplyToCanvas
    || prev.onEditUserMessage !== next.onEditUserMessage
    || prev.onRegenerate !== next.onRegenerate
    || prev.onFork !== next.onFork
    || prev.onSessionJump !== next.onSessionJump
    || prev.getLaterMessageCount !== next.getLaterMessageCount
  ) {
    return false;
  }
  if (hasExpandedToolChange(prev.tools, next.tools, prev.expandedTools, next.expandedTools)) {
    return false;
  }
  if (
    prev.nodes !== next.nodes
    && messageHasNodeMentionMarker(next.message)
    && haveNodeMentionTargetsChanged(prev.nodes, next.nodes)
  ) {
    return false;
  }
  return true;
});
