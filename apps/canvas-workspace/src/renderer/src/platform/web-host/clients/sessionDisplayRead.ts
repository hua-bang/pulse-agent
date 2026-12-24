import { isStorageError, type PulseStorage } from '@pulse-coder/storage';
import type { AgentChatMessage } from '../../../../../shared/agent-chat';
import { extractConversationMessages } from '../remotePaths';
import {
  type CachedSessionPayload,
  createSessionIdbCache,
  type SessionPersistentCache,
} from './sessionIdbCache';

/**
 * Cap oversized tool-call args/results on remote display reads (keeps full
 * tool names, statuses, descriptions, and MCP App payloads intact; DB is untouched).
 */
export const DISPLAY_TOOL_COMPACT_MAX_CHARS = 2048;
/** Fetch only the latest window on initial remote load; older messages page in on demand. */
export const DISPLAY_INITIAL_TAIL_LIMIT = 40;
const MAX_CACHED_CONVERSATIONS = 24;

export interface DisplayConversationPage {
  messages: AgentChatMessage[];
  totalMessages?: number;
  firstPosition?: number;
  hasMore: boolean;
}

export interface SessionDisplayReader {
  read(storage: PulseStorage, scopeId: string, sessionId: string): Promise<DisplayConversationPage>;
  prefetch(storage: PulseStorage, scopeId: string, sessionId: string): void;
  readActive(
    storage: PulseStorage,
    scopeId: string,
  ): Promise<{ sessionId: string | null; page: DisplayConversationPage }>;
  readEarlier(
    storage: PulseStorage,
    scopeId: string,
    sessionId: string,
    beforePosition: number,
    limit?: number,
  ): Promise<DisplayConversationPage>;
  getWindowOffset(scopeId: string, sessionId: string): number;
  invalidate(scopeId: string, sessionId?: string): void;
}

export interface SessionDisplayReaderOptions {
  namespace?: string;
  compactToolsMaxChars?: number;
  tailLimit?: number;
  persistentCache?: SessionPersistentCache;
}

export function createSessionDisplayReader(
  options: SessionDisplayReaderOptions = {},
): SessionDisplayReader {
  const compactToolsMaxChars = options.compactToolsMaxChars ?? DISPLAY_TOOL_COMPACT_MAX_CHARS;
  const tailLimit = options.tailLimit ?? DISPLAY_INITIAL_TAIL_LIMIT;
  const namespace = (options.namespace ?? '').replace(/\/+$/, '');
  const persistent = options.persistentCache ?? createSessionIdbCache();
  const cache = new Map<string, CachedSessionPayload>();
  const windowOffsets = new Map<string, number>();
  const inFlightReads = new Map<string, Promise<DisplayConversationPage>>();
  const keyOf = (scopeId: string, sessionId: string) =>
    namespace ? `${namespace}\0${scopeId}\0${sessionId}` : `${scopeId}\0${sessionId}`;
  const scopePrefix = (scopeId: string) =>
    namespace ? `${namespace}\0${scopeId}\0` : `${scopeId}\0`;

  const setCached = (key: string, entry: CachedSessionPayload, persist = true) => {
    cache.delete(key);
    cache.set(key, entry);
    if (cache.size > MAX_CACHED_CONVERSATIONS) {
      const oldest = cache.keys().next().value;
      if (oldest) cache.delete(oldest);
    }
    if (persist) {
      void persistent.put(key, entry);
    }
  };

  const toPage = (entry: CachedSessionPayload): DisplayConversationPage => ({
    messages: entry.messages,
    ...(typeof entry.totalMessages === 'number' ? { totalMessages: entry.totalMessages } : {}),
    ...(typeof entry.firstPosition === 'number' ? { firstPosition: entry.firstPosition } : {}),
    hasMore: Boolean(entry.hasMore),
  });

  const performRead = async (
    storage: PulseStorage,
    scopeId: string,
    sessionId: string,
  ): Promise<DisplayConversationPage> => {
    const key = keyOf(scopeId, sessionId);
    let cached = cache.get(key);
    if (!cached) {
      const persisted = await persistent.get(key);
      if (persisted) {
        cached = persisted;
        setCached(key, persisted, false);
      }
    }
    if (typeof storage.conversations.readTail === 'function') {
      try {
        const tail = await storage.conversations.readTail(scopeId, sessionId, {
          tailLimit,
          compactToolsMaxChars,
          ...(cached ? { knownRevision: cached.revision } : {}),
        });
          if (!tail) {
            cache.delete(key);
            windowOffsets.delete(key);
            void persistent.delete(key);
            return { messages: [], hasMore: false };
          }
          if (tail.unchanged && cached) {
            setCached(key, cached, false);
            windowOffsets.set(key, cached.firstPosition ?? 0);
            return toPage(cached);
          }
          const messages = extractConversationMessages(tail as unknown as { messages?: unknown[] });
          const firstPosition = typeof tail.firstPosition === 'number' ? tail.firstPosition : 0;
          const entry: CachedSessionPayload = {
            revision: typeof tail.revision === 'number' ? tail.revision : 0,
            messages,
            totalMessages: typeof tail.totalMessages === 'number' ? tail.totalMessages : messages.length,
            firstPosition,
            hasMore: Boolean(tail.hasMore),
          };
          windowOffsets.set(key, firstPosition);
          if (typeof tail.revision === 'number') {
            setCached(key, entry);
          }
          return toPage(entry);
        } catch (err) {
          // Older vps-daemon builds do not expose conversations.readTail yet;
          // fall back transparently to conversations.read.
          if (!isStorageError(err) || err.code !== 'invalid_argument') {
            throw err;
          }
        }
      }
      const conv = await storage.conversations.read(scopeId, sessionId);
      if (!conv) {
        cache.delete(key);
        windowOffsets.delete(key);
        void persistent.delete(key);
        return { messages: [], hasMore: false };
      }
      const messages = extractConversationMessages(conv as unknown as { messages?: unknown[] });
      windowOffsets.set(key, 0);
      const entry: CachedSessionPayload = {
        revision: typeof conv.revision === 'number' ? conv.revision : 0,
        messages,
        totalMessages: messages.length,
        firstPosition: 0,
        hasMore: false,
      };
      if (typeof conv.revision === 'number') {
        setCached(key, entry);
      }
      return toPage(entry);
    };

  const readDeduped = (storage: PulseStorage, scopeId: string, sessionId: string): Promise<DisplayConversationPage> => {
    const key = keyOf(scopeId, sessionId);
    const existing = inFlightReads.get(key);
    if (existing) return existing;
    const task = performRead(storage, scopeId, sessionId).finally(() => {
      inFlightReads.delete(key);
    });
    inFlightReads.set(key, task);
    return task;
  };

  return {
    read: readDeduped,
    prefetch(storage, scopeId, sessionId) {
      const key = keyOf(scopeId, sessionId);
      if (cache.has(key) || inFlightReads.has(key)) return;
      void readDeduped(storage, scopeId, sessionId).catch(() => undefined);
    },

    async readActive(storage, scopeId) {
      if (typeof storage.conversations.readActiveTail === 'function') {
        try {
          const res = await storage.conversations.readActiveTail(scopeId, {
            tailLimit,
            compactToolsMaxChars,
          });
          if (!res?.sessionId) {
            return { sessionId: null, page: { messages: [], hasMore: false } };
          }
          const key = keyOf(scopeId, res.sessionId);
          if (!res.snapshot) {
            return { sessionId: res.sessionId, page: { messages: [], hasMore: false } };
          }
          const messages = extractConversationMessages(res.snapshot as unknown as { messages?: unknown[] });
          const firstPosition = typeof res.snapshot.firstPosition === 'number' ? res.snapshot.firstPosition : 0;
          const entry: CachedSessionPayload = {
            revision: typeof res.snapshot.revision === 'number' ? res.snapshot.revision : 0,
            messages,
            totalMessages: typeof res.snapshot.totalMessages === 'number' ? res.snapshot.totalMessages : messages.length,
            firstPosition,
            hasMore: Boolean(res.snapshot.hasMore),
          };
          windowOffsets.set(key, firstPosition);
          if (typeof res.snapshot.revision === 'number') {
            setCached(key, entry);
          }
          return { sessionId: res.sessionId, page: toPage(entry) };
        } catch (err) {
          if (!isStorageError(err) || err.code !== 'invalid_argument') {
            throw err;
          }
        }
      }
      const scope = await storage.conversationScopes.read(scopeId);
      let activeId = scope?.currentSessionId ?? null;
      if (!activeId) {
        const page = await storage.conversations.list(scopeId, { limit: 1 });
        activeId = page.items[0]?.sessionId ?? null;
      }
      if (!activeId) return { sessionId: null, page: { messages: [], hasMore: false } };
      return { sessionId: activeId, page: await this.read(storage, scopeId, activeId) };
    },

    async readEarlier(storage, scopeId, sessionId, beforePosition, limit = tailLimit) {
      if (typeof storage.conversations.readTail !== 'function' || beforePosition <= 0) {
        return { messages: [], firstPosition: 0, hasMore: false };
      }
      const key = keyOf(scopeId, sessionId);
      const tail = await storage.conversations.readTail(scopeId, sessionId, {
        tailLimit: limit,
        beforePosition,
        compactToolsMaxChars,
      });
      if (!tail) {
        return { messages: [], firstPosition: 0, hasMore: false };
      }
      const messages = extractConversationMessages(tail as unknown as { messages?: unknown[] });
      const firstPosition = typeof tail.firstPosition === 'number' ? tail.firstPosition : 0;
      const prevOffset = windowOffsets.get(key);
      windowOffsets.set(
        key,
        prevOffset !== undefined ? Math.min(prevOffset, firstPosition) : firstPosition,
      );
      return {
        messages,
        totalMessages: typeof tail.totalMessages === 'number' ? tail.totalMessages : undefined,
        firstPosition,
        hasMore: Boolean(tail.hasMore),
      };
    },

    getWindowOffset(scopeId, sessionId) {
      return windowOffsets.get(keyOf(scopeId, sessionId)) ?? 0;
    },

    invalidate(scopeId, sessionId) {
      if (sessionId !== undefined) {
        const key = keyOf(scopeId, sessionId);
        cache.delete(key);
        windowOffsets.delete(key);
        void persistent.delete(key);
        return;
      }
      const prefix = scopePrefix(scopeId);
      for (const key of cache.keys()) {
        if (key.startsWith(prefix)) cache.delete(key);
      }
      for (const key of windowOffsets.keys()) {
        if (key.startsWith(prefix)) windowOffsets.delete(key);
      }
      void persistent.deleteByPrefix(prefix);
    },
  };
}
