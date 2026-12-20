import { randomUUID } from 'node:crypto';
import type { ConversationSnapshot, EntityRecord, PulseStorage } from '@pulse-coder/storage';
import type { ChatRoomContentBlock } from './chat-room.js';

export interface StoredChatAttachment {
  id: string;
  path: string;
  fileName?: string;
  mimeType?: string;
  sizeBytes?: number;
}

export interface StoredChatMessage {
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
  senderName?: string;
  runId?: string;
  /** `stopped` / `failed` mark a reply that did not finish normally. */
  turnStatus?: 'stopped' | 'failed';
  contextSnapshot?: Record<string, unknown>;
  attachments?: StoredChatAttachment[];
  contentBlocks?: ChatRoomContentBlock[];
  toolCalls?: Array<{
    id: number;
    name: string;
    args?: Record<string, unknown>;
    toolCallId?: string;
    status: 'succeeded' | 'failed' | 'cancelled';
    result?: unknown;
    error?: string;
  }>;
}

const MAX_COMMIT_ATTEMPTS = 3;

export function extractStoredMessages(raw: unknown): StoredChatMessage[] {
  if (!raw || typeof raw !== 'object') return [];
  const obj = raw as { messages?: unknown[]; entries?: Array<{ data?: unknown }> };
  const list = Array.isArray(obj.messages)
    ? obj.messages
    : Array.isArray(obj.entries)
      ? obj.entries.map((e) => e?.data)
      : [];
  const out: StoredChatMessage[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if ((rec.role === 'user' || rec.role === 'assistant') && typeof rec.content === 'string') {
      out.push({
        role: rec.role,
        content: rec.content,
        timestamp: typeof rec.timestamp === 'number' ? rec.timestamp : Date.now(),
        ...(typeof rec.senderName === 'string' ? { senderName: rec.senderName } : {}),
        ...(typeof rec.runId === 'string' ? { runId: rec.runId } : {}),
        ...(rec.turnStatus === 'stopped' || rec.turnStatus === 'failed' ? { turnStatus: rec.turnStatus } : {}),
        ...(rec.contextSnapshot && typeof rec.contextSnapshot === 'object' && !Array.isArray(rec.contextSnapshot)
          ? { contextSnapshot: rec.contextSnapshot as Record<string, unknown> }
          : {}),
        ...(Array.isArray(rec.attachments) && rec.attachments.length > 0
          ? { attachments: rec.attachments as StoredChatAttachment[] }
          : {}),
        ...(Array.isArray(rec.contentBlocks) && rec.contentBlocks.length > 0
          ? { contentBlocks: rec.contentBlocks as ChatRoomContentBlock[] }
          : {}),
        ...(Array.isArray(rec.toolCalls) ? { toolCalls: rec.toolCalls as StoredChatMessage['toolCalls'] } : {}),
      });
    }
  }
  return out;
}

function isRevisionConflict(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 'revision_conflict' || code === 'conflict';
}

function toStoredRecord(msg: StoredChatMessage): EntityRecord {
  return JSON.parse(
    JSON.stringify({
      id: `msg-${randomUUID().slice(0, 8)}`,
      ...msg,
    }),
  ) as EntityRecord;
}

/**
 * Append messages to a conversation and point the scope at it. Retries on a
 * revision conflict, so a desktop write that lands between read and commit
 * does not lose this turn.
 */
export async function appendConversationMessages(
  storage: PulseStorage,
  workspaceId: string,
  sessionId: string,
  newMessages: StoredChatMessage[],
  titleHint: string,
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const existing = await storage.conversations.read(workspaceId, sessionId);
      await commitOnce(storage, workspaceId, sessionId, existing, { mode: 'append', messages: newMessages }, titleHint);
      break;
    } catch (err) {
      if (attempt >= MAX_COMMIT_ATTEMPTS || !isRevisionConflict(err)) throw err;
    }
  }
  await pointScopeAtSession(storage, workspaceId, sessionId);
}

export interface ConversationEdit {
  truncateAt: number;
  revision: number;
  generation: string;
}

/** Never retry a destructive cut against a newer snapshot. */
export async function replaceConversationMessages(
  storage: PulseStorage,
  workspaceId: string,
  sessionId: string,
  edit: ConversationEdit,
  replacement: StoredChatMessage,
  titleHint: string,
): Promise<StoredChatMessage[]> {
  const existing = await storage.conversations.read(workspaceId, sessionId);
  if (!existing || existing.revision !== edit.revision || existing.generation !== edit.generation
    || existing.messages[edit.truncateAt]?.role !== 'user') {
    throw new Error('Conversation changed. Refresh before editing.');
  }
  const prefix = existing.messages.slice(0, edit.truncateAt);
  await commitOnce(storage, workspaceId, sessionId, existing, {
    mode: 'replace',
    messages: [...prefix, toStoredRecord(replacement)],
  }, titleHint);
  await pointScopeAtSession(storage, workspaceId, sessionId);
  return extractStoredMessages({ messages: prefix });
}

async function pointScopeAtSession(storage: PulseStorage, workspaceId: string, sessionId: string): Promise<void> {
  const scope = await storage.conversationScopes.read(workspaceId).catch(() => null);
  await storage.conversationScopes.commit({
    scopeId: workspaceId,
    expectedRevision: scope?.revision ?? null,
    currentSessionId: sessionId,
  }).catch(() => undefined);
}

async function commitOnce(
  storage: PulseStorage,
  workspaceId: string,
  sessionId: string,
  existing: ConversationSnapshot | null,
  op: { mode: 'append'; messages: StoredChatMessage[] } | { mode: 'replace'; messages: EntityRecord[] },
  titleHint: string,
): Promise<void> {
  const prevMeta = (existing?.metadata ?? {}) as Record<string, unknown>;
  const prevSession =
    prevMeta.session && typeof prevMeta.session === 'object' && !Array.isArray(prevMeta.session)
      ? (prevMeta.session as Record<string, unknown>)
      : {};
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const title = typeof prevMeta.title === 'string' && prevMeta.title ? prevMeta.title : titleHint.slice(0, 60);
  const startedAt = typeof prevSession.startedAt === 'string' ? prevSession.startedAt : nowIso;
  const lastContent = op.messages.at(-1)?.content;
  const messageCount = op.mode === 'replace'
    ? op.messages.length
    : extractStoredMessages(existing).length + op.messages.length;
  await storage.conversations.commit({
    scopeId: workspaceId,
    sessionId,
    expectedRevision: existing?.revision ?? null,
    expectedGeneration: existing?.generation,
    metadata: {
      ...prevMeta,
      session: {
        ...prevSession,
        sessionId,
        workspaceId,
        startedAt,
        title,
      },
      title,
      date: typeof prevMeta.date === 'string' ? prevMeta.date : startedAt.slice(0, 10),
      updatedAt: now,
      messageCount,
      preview: typeof lastContent === 'string' ? lastContent.slice(0, 120) : '',
    },
    ...(op.mode === 'replace' ? { replaceMessages: op.messages } : { appendMessages: op.messages.map(toStoredRecord) }),
  });
}
