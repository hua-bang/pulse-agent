import { useMemo, useRef } from 'react';
import type { AgentChatMessage } from '../../../../types';

export interface ChatAnchor {
  /** Index into the `messages` array this anchor points at. */
  index: number;
  /** Short, mention-stripped label for the TOC entry. */
  label: string;
}

const MAX_LABEL_LEN = 60;

const cleanAnchorLabel = (raw: string): string => {
  const stripped = raw
    .replace(/@\[[^\]]+\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!stripped) return '';
  return stripped.length > MAX_LABEL_LEN
    ? `${stripped.slice(0, MAX_LABEL_LEN - 1)}…`
    : stripped;
};

/**
 * Build a TOC-style anchor list for a chat session.
 *
 * Each user message starts a new conversation segment, so we surface one
 * anchor per user turn. Anchors are derived state only — nothing here is
 * persisted, and the list is rebuilt whenever `messages` changes.
 */
export const buildChatAnchors = (messages: AgentChatMessage[]): ChatAnchor[] => {
  const anchors: ChatAnchor[] = [];
  messages.forEach((message, index) => {
    if (message.role !== 'user') return;
    const label = cleanAnchorLabel(message.content || '')
      || cleanAnchorLabel(message.attachments?.[0]?.fileName ?? '');
    anchors.push({
      index,
      label: label || `Turn ${anchors.length + 1}`,
    });
  });
  return anchors;
};

/**
 * Memoized anchor list that skips rebuilding when only assistant messages
 * stream or update, preserving referential identity for memoized headers.
 */
export const useChatAnchors = (messages: AgentChatMessage[]): ChatAnchor[] => {
  const cacheRef = useRef<{
    userEntries: Array<{ index: number; message: AgentChatMessage }>;
    anchors: ChatAnchor[];
  } | null>(null);
  return useMemo(() => {
    const prev = cacheRef.current;
    if (prev) {
      let userPos = 0;
      let unchanged = true;
      for (let i = 0; i < messages.length; i += 1) {
        const msg = messages[i];
        if (msg.role !== 'user') continue;
        const entry = prev.userEntries[userPos];
        if (!entry || entry.index !== i || entry.message !== msg) {
          unchanged = false;
          break;
        }
        userPos += 1;
      }
      if (unchanged && userPos === prev.userEntries.length) {
        return prev.anchors;
      }
    }
    const userEntries: Array<{ index: number; message: AgentChatMessage }> = [];
    for (let i = 0; i < messages.length; i += 1) {
      const msg = messages[i];
      if (msg.role === 'user') userEntries.push({ index: i, message: msg });
    }
    const anchors = buildChatAnchors(messages);
    cacheRef.current = { userEntries, anchors };
    return anchors;
  }, [messages]);
};

/** DOM id used by ChatMessage so anchors can scroll into view. */
export const buildAnchorElementId = (workspaceId: string, index: number, surface?: string): string => (
  surface ? `chat-anchor-${surface}-${workspaceId}-${index}` : `chat-anchor-${workspaceId}-${index}`
);
