import { useCallback } from 'react';
import type {
  AgentChatMessage,
  AgentRequestContext,
  ChatImageAttachment,
} from '../../../types';
import type { ConversationKey } from '../../../../../shared/conversation-runtime';
import { readConversationSnapshot } from './conversationStore';

type SendMessage = (
  text: string,
  requestContext?: AgentRequestContext,
  attachments?: ChatImageAttachment[],
  truncateAt?: number,
) => Promise<boolean>;

/** The user turn an assistant (or stopped/failed) message answered. */
export function findAnsweredUserIndex(messages: AgentChatMessage[], index: number): number {
  for (let cursor = Math.min(index, messages.length - 1); cursor >= 0; cursor -= 1) {
    if (messages[cursor]?.role === 'user') return cursor;
  }
  return -1;
}

/**
 * Messages after the turn that `index` belongs to. Edit and regenerate cut
 * the conversation at that turn, so these messages are removed with it.
 */
export function countLaterMessages(messages: AgentChatMessage[], index: number): number {
  const userIndex = findAnsweredUserIndex(messages, index);
  if (userIndex < 0) return 0;
  const nextUserIndex = messages.findIndex((message, cursor) => cursor > userIndex && message.role === 'user');
  return nextUserIndex < 0 ? 0 : messages.length - nextUserIndex;
}

/**
 * The resent turn keeps the context it was first sent with: its recorded
 * selection, tabs, plugins and execution mode, not whatever is selected now.
 */
export function recoveryRequestContext(
  source: AgentChatMessage,
  fallback?: AgentRequestContext,
): AgentRequestContext | undefined {
  const snapshot = source.contextSnapshot;
  if (!snapshot) return source.mcpAppContext === undefined && source.mcpAppMentions === undefined
    ? fallback : { ...fallback, mcpAppContext: source.mcpAppContext, mcpAppMentions: source.mcpAppMentions };
  const scoped = [snapshot.selectedNodes, snapshot.tags, snapshot.canvases, snapshot.domSelections]
    .some(refs => (refs?.length ?? 0) > 0);
  return {
    executionMode: snapshot.executionMode,
    ...(scoped ? { scope: 'selected_nodes' as const } : {}),
    selectedNodes: snapshot.selectedNodes,
    tags: snapshot.tags,
    canvases: snapshot.canvases,
    domSelections: snapshot.domSelections,
    tabs: snapshot.tabs,
    plugins: snapshot.plugins,
    contextSnapshot: snapshot,
    mcpAppContext: source.mcpAppContext ?? null,
    mcpAppMentions: source.mcpAppMentions ?? [],
  };
}

function editContext(messages: AgentChatMessage[], source: AgentChatMessage, fallback?: AgentRequestContext) {
  return {
    ...recoveryRequestContext(source, fallback),
    editBase: { messageCount: messages.length, lastRunId: messages.at(-1)?.runId },
  };
}

/**
 * Edit and regenerate replace a user turn in the same conversation: the
 * runtime drops history from that turn and runs it again, keeping the
 * turn's attachments. No branch or pointer change is involved.
 */
export function useConversationRecovery(key: ConversationKey, sendMessage: SendMessage) {
  const editUserMessage = useCallback((
    index: number,
    newContent: string,
    requestContext?: AgentRequestContext,
  ): Promise<boolean> => {
    const messages = readConversationSnapshot(key).messages;
    const source = messages[index];
    if (source?.role !== 'user' || !newContent.trim()) return Promise.resolve(false);
    return sendMessage(newContent, editContext(messages, source, requestContext), source.attachments ?? [], index);
  }, [key, sendMessage]);

  const regenerateAssistantMessage = useCallback((
    index: number,
    requestContext?: AgentRequestContext,
  ): Promise<boolean> => {
    const messages = readConversationSnapshot(key).messages;
    const userIndex = findAnsweredUserIndex(messages, index);
    const source = messages[userIndex];
    if (!source) return Promise.resolve(false);
    return sendMessage(
      source.content,
      editContext(messages, source, requestContext),
      source.attachments ?? [],
      userIndex,
    );
  }, [key, sendMessage]);

  return { editUserMessage, regenerateAssistantMessage };
}
