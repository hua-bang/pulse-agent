import { AsyncLocalStorage } from 'node:async_hooks';
import type { ConversationKey } from '../../../../shared/conversation-runtime';
import { GLOBAL_CHAT_STORE_ID } from '../../../../shared/agent-chat';

// Engines reuse the same tool set across conversations. Bind ownership to
// the executing turn, never to whichever conversation was opened last.
export const workerTurn = new AsyncLocalStorage<ConversationKey & { batchId?: string }>();

export function workerSession(workspaceId: string) {
  const key = workerTurn.getStore();
  return key?.storeId === (workspaceId || GLOBAL_CHAT_STORE_ID) ? key.sessionId : undefined;
}

export function workerBatchId(workspaceId: string) {
  const key = workerTurn.getStore();
  return key?.storeId === (workspaceId || GLOBAL_CHAT_STORE_ID) ? key.batchId : undefined;
}
