import type {
  CommitReceipt,
  ConversationCommit,
  ConversationReadOptions,
  ConversationRepository,
  ConversationSnapshot,
  ConversationTailSnapshot,
  EntityRecord,
  JsonObject,
  JsonValue,
  Page,
  PageRequest,
} from '../contracts.js';
import { RevisionConflictError, StorageError } from '../errors.js';
import type { SqliteContext } from './context.js';
import { decodeCursor, decodeJson, encodeCursor, encodeJson, pageLimit, validateId } from './validation.js';
import { createWorkspaceVisibility } from './workspace-visibility.js';

interface ConversationRow {
  scope_id: string;
  session_id: string;
  revision: number;
  metadata: string;
}

interface MessageRow {
  id: string;
  body: string;
}

interface PositionedMessageRow extends MessageRow {
  position: number;
}

interface EncodedMessage {
  id: string;
  body: string;
}

function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}\n… [truncated ${value.length - maxChars} chars]`;
}

function compactToolArgs(args: JsonValue | undefined, maxChars: number): JsonValue | undefined {
  if (typeof args === 'string') {
    return args.length > maxChars ? truncateText(args, maxChars) : args;
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return args;
  }
  let changed = false;
  const next: JsonObject = {};
  for (const [key, val] of Object.entries(args)) {
    if (typeof val === 'string' && val.length > maxChars) {
      next[key] = truncateText(val, maxChars);
      changed = true;
    } else {
      next[key] = val;
    }
  }
  return changed ? next : args;
}

function compactMessageToolCalls(message: EntityRecord, maxChars: number): EntityRecord {
  const rawTools = message.toolCalls;
  if (!Array.isArray(rawTools) || rawTools.length === 0) return message;
  let changed = false;
  const compacted = rawTools.map(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
    const tool = entry as JsonObject;
    let toolChanged = false;
    const next: JsonObject = { ...tool };
    if (typeof tool.result === 'string' && tool.result.length > maxChars) {
      next.result = truncateText(tool.result, maxChars);
      toolChanged = true;
    }
    if (typeof tool.streamedContent === 'string' && tool.streamedContent.length > maxChars) {
      next.streamedContent = truncateText(tool.streamedContent, maxChars);
      toolChanged = true;
    }
    if (tool.args !== undefined) {
      const nextArgs = compactToolArgs(tool.args, maxChars);
      if (nextArgs !== tool.args && nextArgs !== undefined) {
        next.args = nextArgs;
        toolChanged = true;
      }
    }
    if (toolChanged) {
      changed = true;
      return next;
    }
    return entry;
  });
  return changed ? { ...message, toolCalls: compacted } : message;
}

function validateOptionalPositiveInt(value: number | undefined, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new StorageError('invalid_argument', `${label} must be a positive safe integer`);
  }
  return value;
}

function validateOptionalNonNegativeInt(value: number | undefined, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new StorageError('invalid_argument', `${label} must be a non-negative safe integer`);
  }
  return value;
}

function validateRevision(revision: number | null, allowCreate: boolean): void {
  if (revision === null && allowCreate) return;
  if (revision === null || !Number.isSafeInteger(revision) || revision < 1) {
    const expected = allowCreate ? 'null or a positive safe integer' : 'a positive safe integer';
    throw new StorageError('invalid_argument', `expectedRevision must be ${expected}`);
  }
}

function encodeMessages(messages: readonly EntityRecord[] | undefined): EncodedMessage[] {
  if (messages === undefined) return [];
  if (!Array.isArray(messages)) {
    throw new StorageError('invalid_argument', 'Messages must be an array');
  }
  return messages.map(message => {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      throw new StorageError('invalid_argument', 'Each message must be an object');
    }
    validateId(message.id, 'message id');
    return { id: message.id, body: encodeJson(message) };
  });
}

function metadataFromRow(row: ConversationRow, generation: string): Omit<ConversationSnapshot, 'messages'> {
  return {
    generation,
    scopeId: row.scope_id,
    sessionId: row.session_id,
    revision: row.revision,
    metadata: decodeJson<JsonObject>(row.metadata),
  };
}

/** Synchronous adapter operations; mutations require an existing database transaction. */
export interface ConversationOperations {
  read(scopeId: string, sessionId: string): ConversationSnapshot | null;
  readTail(scopeId: string, sessionId: string, options?: ConversationReadOptions): ConversationTailSnapshot | null;
  list(scopeId: string, request?: PageRequest): Page<Omit<ConversationSnapshot, 'messages'>>;
  commit(input: ConversationCommit): CommitReceipt;
  remove(scopeId: string, sessionId: string, expectedRevision: number): CommitReceipt;
}

export function createConversationOperations(ctx: SqliteContext): ConversationOperations {
  const { db } = ctx;
  const visibility = createWorkspaceVisibility(ctx);
  const findConversation = db.prepare(`
    SELECT scope_id, session_id, revision, metadata FROM conversations
    WHERE scope_id = ? AND session_id = ?
  `);
  const findMessages = db.prepare(`
    SELECT id, body FROM conversation_messages
    WHERE scope_id = ? AND session_id = ? ORDER BY position
  `);
  const countMessages = db.prepare(`
    SELECT COUNT(*) AS count FROM conversation_messages
    WHERE scope_id = ? AND session_id = ?
  `);
  const findTailMessages = db.prepare(`
    SELECT id, position, body FROM conversation_messages
    WHERE scope_id = ? AND session_id = ? AND (? IS NULL OR position < ?)
    ORDER BY position DESC LIMIT ?
  `);
  const findMessagesBefore = db.prepare(`
    SELECT id, position, body FROM conversation_messages
    WHERE scope_id = ? AND session_id = ? AND (? IS NULL OR position < ?)
    ORDER BY position
  `);
  const findMessageIds = db.prepare(`
    SELECT id FROM conversation_messages
    WHERE scope_id = ? AND session_id = ? ORDER BY position
  `);
  const findMessage = db.prepare(`
    SELECT id FROM conversation_messages WHERE scope_id = ? AND session_id = ? AND id = ?
  `);
  const findLastPosition = db.prepare(`
    SELECT MAX(position) AS position FROM conversation_messages WHERE scope_id = ? AND session_id = ?
  `);
  const insertConversation = db.prepare(`
    INSERT INTO conversations (scope_id, session_id, revision, metadata) VALUES (?, ?, ?, ?)
  `);
  const updateConversation = db.prepare(`
    UPDATE conversations SET revision = ?, metadata = ? WHERE scope_id = ? AND session_id = ?
  `);
  const insertMessage = db.prepare(`
    INSERT INTO conversation_messages (scope_id, session_id, id, position, body) VALUES (?, ?, ?, ?, ?)
  `);
  const deleteMessagesFrom = db.prepare(
    'DELETE FROM conversation_messages WHERE scope_id = ? AND session_id = ? AND position >= ?',
  );
  const deleteConversation = db.prepare('DELETE FROM conversations WHERE scope_id = ? AND session_id = ?');
  const listConversations = db.prepare(`
    SELECT scope_id, session_id, revision, metadata FROM conversations
    WHERE scope_id = ? AND (? IS NULL OR session_id > ?)
      AND NOT EXISTS (SELECT 1 FROM workspace_trash WHERE workspace_id = conversations.scope_id)
    ORDER BY session_id LIMIT ?
  `);

  const readTransaction = db.transaction((scopeId: string, sessionId: string): ConversationSnapshot | null => {
    if (visibility.isTrashed(scopeId)) return null;
    const row = findConversation.get(scopeId, sessionId) as ConversationRow | undefined;
    if (!row) return null;
    const messages = findMessages.all(scopeId, sessionId) as MessageRow[];
    return {
      ...metadataFromRow(row, ctx.generation),
      messages: messages.map(message => decodeJson<EntityRecord>(message.body)),
    };
  });

  const readTailTransaction = db.transaction(
    (scopeId: string, sessionId: string, options: ConversationReadOptions = {}): ConversationTailSnapshot | null => {
      if (visibility.isTrashed(scopeId)) return null;
      const row = findConversation.get(scopeId, sessionId) as ConversationRow | undefined;
      if (!row) return null;
      const totalMessages = (countMessages.get(scopeId, sessionId) as { count: number }).count;
      if (options.knownRevision !== undefined && options.knownRevision === row.revision) {
        return {
          ...metadataFromRow(row, ctx.generation),
          messages: [],
          totalMessages,
          hasMore: false,
          unchanged: true,
        };
      }
      const tailLimit = validateOptionalPositiveInt(options.tailLimit, 'tailLimit');
      const beforePosition = validateOptionalNonNegativeInt(options.beforePosition, 'beforePosition') ?? null;
      const compactMax = validateOptionalPositiveInt(options.compactToolsMaxChars, 'compactToolsMaxChars');

      let slice: PositionedMessageRow[];
      let hasMore = false;
      if (tailLimit !== undefined) {
        const rows = findTailMessages.all(
          scopeId,
          sessionId,
          beforePosition,
          beforePosition,
          tailLimit + 1,
        ) as PositionedMessageRow[];
        hasMore = rows.length > tailLimit;
        slice = rows.slice(0, tailLimit).reverse();
      } else {
        slice = findMessagesBefore.all(scopeId, sessionId, beforePosition, beforePosition) as PositionedMessageRow[];
      }

      const messages = slice.map(message => {
        const decoded = decodeJson<EntityRecord>(message.body);
        return compactMax !== undefined ? compactMessageToolCalls(decoded, compactMax) : decoded;
      });
      const firstPosition = slice.length > 0 ? slice[0].position : undefined;
      return {
        ...metadataFromRow(row, ctx.generation),
        messages,
        totalMessages,
        ...(firstPosition !== undefined ? { firstPosition } : {}),
        hasMore,
      };
    },
  );

  const commitMutation = (
    input: ConversationCommit,
    messages: EncodedMessage[],
    metadata: string | undefined,
  ) => {
    const { scopeId, sessionId, expectedRevision } = input;
    visibility.assertWritable(scopeId);
    if (input.expectedGeneration !== undefined && input.expectedGeneration !== ctx.generation) {
      throw new StorageError('revision_conflict', 'Conversation belongs to a different storage generation');
    }
    const current = findConversation.get(scopeId, sessionId) as ConversationRow | undefined;
    const actualRevision = current?.revision ?? null;
    if (actualRevision !== expectedRevision) {
      throw new RevisionConflictError(sessionId, expectedRevision, actualRevision);
    }

    const revision = ctx.nextRevision('conversation', scopeId, sessionId);
    const nextMetadata = metadata ?? current?.metadata ?? encodeJson({});
    if (current) {
      updateConversation.run(revision, nextMetadata, scopeId, sessionId);
    } else {
      insertConversation.run(scopeId, sessionId, revision, nextMetadata);
    }

    const changedIds = new Set<string>();
    let messagesToInsert = messages;
    let position: number;
    if (input.replaceMessages !== undefined) {
      const existing = findMessages.all(scopeId, sessionId) as MessageRow[];
      let prefixLen = 0;
      while (
        prefixLen < existing.length &&
        prefixLen < messages.length &&
        existing[prefixLen].id === messages[prefixLen].id &&
        existing[prefixLen].body === messages[prefixLen].body
      ) {
        prefixLen += 1;
      }
      if (prefixLen < existing.length) {
        for (let i = prefixLen; i < existing.length; i += 1) {
          changedIds.add(existing[i].id);
        }
        deleteMessagesFrom.run(scopeId, sessionId, prefixLen);
      }
      messagesToInsert = messages.slice(prefixLen);
      position = prefixLen;
    } else {
      const last = findLastPosition.get(scopeId, sessionId) as { position: number | null };
      position = (last.position ?? -1) + 1;
    }
    for (const message of messagesToInsert) {
      if (findMessage.get(scopeId, sessionId, message.id)) {
        throw new StorageError('invalid_argument', `Duplicate message id: ${message.id}`);
      }
      insertMessage.run(scopeId, sessionId, message.id, position, message.body);
      position += 1;
      changedIds.add(message.id);
    }

    const changeCursor = ctx.change('conversation', scopeId, sessionId, revision, 'updated', [...changedIds]);
    return { revision, changeCursor, generation: ctx.generation };
  };

  const removeMutation = (scopeId: string, sessionId: string, expectedRevision: number) => {
    visibility.assertWritable(scopeId);
    const current = findConversation.get(scopeId, sessionId) as ConversationRow | undefined;
    const actualRevision = current?.revision ?? null;
    if (actualRevision !== expectedRevision) {
      throw new RevisionConflictError(sessionId, expectedRevision, actualRevision);
    }
    const ids = (findMessageIds.all(scopeId, sessionId) as Array<{ id: string }>).map(message => message.id);
    deleteConversation.run(scopeId, sessionId);
    const revision = ctx.nextRevision('conversation', scopeId, sessionId);
    const changeCursor = ctx.change('conversation', scopeId, sessionId, revision, 'removed', ids);
    return { revision, changeCursor, generation: ctx.generation };
  };

  const requireTransaction = () => {
    if (!db.inTransaction) {
      throw new StorageError('storage_unavailable', 'Conversation mutations require a transaction');
    }
  };

  return {
    read(scopeId, sessionId) {
      validateId(scopeId, 'scope id');
      validateId(sessionId, 'session id');
      return readTransaction(scopeId, sessionId);
    },

    readTail(scopeId, sessionId, options) {
      validateId(scopeId, 'scope id');
      validateId(sessionId, 'session id');
      return readTailTransaction(scopeId, sessionId, options);
    },

    list(scopeId, request = {}) {
      validateId(scopeId, 'scope id');
      const limit = pageLimit(request.limit);
      const cursor = decodeCursor(request.cursor) ?? null;
      const rows = listConversations.all(scopeId, cursor, cursor, limit + 1) as ConversationRow[];
      const items = rows.slice(0, limit).map(row => metadataFromRow(row, ctx.generation));
      return {
        items,
        ...(rows.length > limit ? { nextCursor: encodeCursor(items[items.length - 1].sessionId) } : {}),
      };
    },

    commit(input) {
      requireTransaction();
      validateId(input.scopeId, 'scope id');
      validateId(input.sessionId, 'session id');
      validateRevision(input.expectedRevision, true);
      if (input.replaceMessages !== undefined && input.appendMessages !== undefined) {
        throw new StorageError('invalid_argument', 'replaceMessages and appendMessages cannot be combined');
      }
      if (input.metadata !== undefined && (
        input.metadata === null || typeof input.metadata !== 'object' || Array.isArray(input.metadata)
      )) {
        throw new StorageError('invalid_argument', 'metadata must be an object');
      }
      const metadata = input.metadata === undefined ? undefined : encodeJson(input.metadata);
      const messages = encodeMessages(input.replaceMessages !== undefined ? input.replaceMessages : input.appendMessages);
      return commitMutation(input, messages, metadata);
    },

    remove(scopeId, sessionId, expectedRevision) {
      requireTransaction();
      validateId(scopeId, 'scope id');
      validateId(sessionId, 'session id');
      validateRevision(expectedRevision, false);
      return removeMutation(scopeId, sessionId, expectedRevision);
    },
  };
}

export function createConversationRepository(ctx: SqliteContext): ConversationRepository {
  const operations = createConversationOperations(ctx);
  const commit = ctx.db.transaction((input: ConversationCommit) => operations.commit(input));
  const remove = ctx.db.transaction((scopeId: string, sessionId: string, revision: number) => (
    operations.remove(scopeId, sessionId, revision)
  ));
  return {
    async read(scopeId, sessionId) {
      return ctx.guard(() => operations.read(scopeId, sessionId));
    },
    async readTail(scopeId, sessionId, options) {
      return ctx.guard(() => operations.readTail(scopeId, sessionId, options));
    },
    async list(scopeId, request) {
      return ctx.guard(() => operations.list(scopeId, request));
    },
    async commit(input) {
      return ctx.guard(() => commit.immediate(input));
    },
    async remove(scopeId, sessionId, revision) {
      return ctx.guard(() => remove.immediate(scopeId, sessionId, revision));
    },
  };
}
