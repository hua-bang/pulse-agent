import type { ConversationScopeSnapshot, EntityRecord, JsonObject, PulseStorage } from '@pulse-coder/storage';
import { openRemoteStorage } from '@pulse-coder/storage/remote';
import type {
  AgentChatMessage,
  AgentSessionInfo,
  CrossWorkspaceSessionGroup,
} from '../../../../shared/agent-chat';
import type { CanvasWorkspaceApi } from '../../../../shared/api/workspace-api';
import { readSavedWebWorkspaces } from './authGate';
import { createSessionDisplayReader } from './clients/sessionDisplayRead';
import { searchWebSessions } from './clients/webSessionSearch';
import { extractConversationMessages, scopeIdFromRef } from './remotePaths';
import type { WebHostAuthSession } from './types';

type WebSessionMethods = Pick<
  CanvasWorkspaceApi['agent'],
  | 'listSessions'
  | 'listAllSessions'
  | 'getCurrentSession'
  | 'getHistory'
  | 'loadSession'
  | 'loadEarlierMessages'
  | 'renameSession'
  | 'setSessionPinned'
  | 'deleteSession'
  | 'branchSession'
  | 'rewindMessages'
  | 'searchSessions'
  | 'loadCrossWorkspaceSession'
>;

function mintSessionId(): string {
  return `vps-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function toEntityRecords(messages: AgentChatMessage[]): EntityRecord[] {
  return messages.map((msg, idx) =>
    JSON.parse(
      JSON.stringify({
        id: (msg as unknown as { id?: string }).id || `msg-${idx}-${Date.now().toString(36)}`,
        ...msg,
      }),
    ) as EntityRecord,
  );
}

export function createWebSessionClient(
  session: WebHostAuthSession,
  getStorage: () => Promise<PulseStorage>,
  getCurrentWorkspaceId: () => string | undefined,
  listWorkspaces: () => Promise<Array<{ id: string; name: string }>> = async () => [],
): WebSessionMethods {
  const displayReader = createSessionDisplayReader({ namespace: session.endpoint });
  const draftSessionByScope = new Map<string, string>();
  const getOrMintDraftSession = (scopeId: string): string => {
    let id = draftSessionByScope.get(scopeId);
    if (!id) {
      id = mintSessionId();
      draftSessionByScope.set(scopeId, id);
    }
    return id;
  };

  const canAccessGlobal = session.role !== 'viewer';
  const canAccessScope = (scopeId: string): boolean =>
    !session.workspaceId || scopeId === session.workspaceId || (canAccessGlobal && scopeId === '__global_chat__');

  const federatedStorages = new Map<string, Promise<PulseStorage>>();
  const findSavedWorkspace = (scopeId: string) =>
    readSavedWebWorkspaces().find((w) => w.workspaceId === scopeId && w.endpoint && w.token);
  const getStorageForScope = async (scopeId: string): Promise<PulseStorage> => {
    if (scopeId === '__global_chat__' || (session.workspaceId && scopeId === session.workspaceId)) {
      return getStorage();
    }
    const saved = findSavedWorkspace(scopeId);
    if (!saved) return getStorage();
    const savedEp = saved.endpoint.replace(/\/+$/, '');
    const sessionEp = session.endpoint.replace(/\/+$/, '');
    if (savedEp === sessionEp && saved.token === session.token) return getStorage();
    const key = `${savedEp}\0${saved.token}`;
    let pending = federatedStorages.get(key);
    if (!pending) {
      pending = openRemoteStorage({ endpoint: savedEp, token: saved.token, timeoutMs: 5_000, knownGeneration: '' }).catch((err) => {
        federatedStorages.delete(key);
        throw err;
      });
      federatedStorages.set(key, pending);
    }
    return pending;
  };

  const SESSION_LIST_TTL_MS = 2_500;
  const sessionListCache = new Map<string, { expiresAt: number; sessions: AgentSessionInfo[] }>();
  const sessionListInFlight = new Map<string, Promise<AgentSessionInfo[]>>();

  const invalidateSessionList = (scopeId: string) => {
    sessionListCache.delete(scopeId);
  };

  const commitScopePointer = async (
    storage: PulseStorage,
    scopeId: string,
    nextSessionId: string | null,
    snapshot?: ConversationScopeSnapshot | null,
  ) => {
    invalidateSessionList(scopeId);
    const scope = snapshot === undefined ? await storage.conversationScopes.read(scopeId) : snapshot;
    if (scope?.currentSessionId === nextSessionId) return;
    await storage.conversationScopes
      .commit({
        scopeId,
        expectedRevision: scope?.revision ?? null,
        currentSessionId: nextSessionId,
      })
      .catch(() => {});
  };

  const listScopeSessions = async (storage: PulseStorage, scopeId: string): Promise<AgentSessionInfo[]> => {
    const cached = sessionListCache.get(scopeId);
    if (cached && cached.expiresAt > Date.now()) return cached.sessions;
    const pending = sessionListInFlight.get(scopeId);
    if (pending) return pending;

    const task = (async () => {
      const [scope, firstPage] = await Promise.all([
        storage.conversationScopes.read(scopeId),
        storage.conversations.list(scopeId, { limit: 200 }),
      ]);
      const allItems = [...firstPage.items];
      let cursor = firstPage.nextCursor;
      while (cursor) {
        const page = await storage.conversations.list(scopeId, { cursor, limit: 200 });
        allItems.push(...page.items);
        cursor = page.nextCursor;
      }
      const currentId = scope?.currentSessionId ?? allItems[0]?.sessionId ?? null;
      const sessions = allItems
        .map((item) => {
          const meta = (item.metadata ?? {}) as Record<string, unknown>;
          return {
            sessionId: item.sessionId,
            date: typeof meta.date === 'string' ? meta.date : new Date().toISOString().slice(0, 10),
            updatedAt: typeof meta.updatedAt === 'number' ? meta.updatedAt : undefined,
            messageCount: typeof meta.messageCount === 'number' ? meta.messageCount : 0,
            isCurrent: item.sessionId === currentId,
            title: typeof meta.title === 'string' ? meta.title : undefined,
            preview: typeof meta.preview === 'string' ? meta.preview : undefined,
            pinned: typeof meta.pinned === 'boolean' ? meta.pinned : undefined,
          };
        })
        .filter((entry) => entry.messageCount > 0)
        .sort(
          (a, b) =>
            Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
            Number(b.isCurrent) - Number(a.isCurrent) ||
            (b.updatedAt ?? 0) - (a.updatedAt ?? 0),
        );
      sessionListCache.set(scopeId, { expiresAt: Date.now() + SESSION_LIST_TTL_MS, sessions });
      return sessions;
    })().finally(() => {
      sessionListInFlight.delete(scopeId);
    });
    sessionListInFlight.set(scopeId, task);
    return task;
  };

  const updateSessionMetadata = async (
    scopeId: string,
    sessionId: string,
    patcher: (prev: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<{ ok: boolean; activeSessionId?: string | null; error?: string }> => {
    if (session.role === 'viewer') {
      return { ok: false, error: 'Read-only viewer role cannot modify sessions.' };
    }
    if (!canAccessScope(scopeId)) {
      return { ok: false, error: 'Session is outside the accessible workspace.' };
    }
    try {
      const storage = await getStorage();
      const existing = storage.conversations.readTail
        ? await storage.conversations.readTail(scopeId, sessionId, { tailLimit: 1 })
        : await storage.conversations.read(scopeId, sessionId);
      if (!existing) {
        return { ok: false, error: 'Session not found.' };
      }
      const nextMeta = patcher((existing.metadata ?? {}) as Record<string, unknown>);
      await storage.conversations.commit({
        scopeId,
        sessionId,
        expectedRevision: existing.revision,
        metadata: nextMeta as JsonObject,
      });
      invalidateSessionList(scopeId);
      const scope = await storage.conversationScopes.read(scopeId).catch(() => null);
      return { ok: true, activeSessionId: scope?.currentSessionId ?? sessionId };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  return {
    listSessions: async (scopeRef) => {
      try {
        const scopeId = scopeIdFromRef(scopeRef, getCurrentWorkspaceId());
        if (!canAccessScope(scopeId)) {
          return { ok: true, sessions: [] };
        }
        const storage = await getStorage();
        const sessions = await listScopeSessions(storage, scopeId);
        return { ok: true, sessions };
      } catch (err) {
        return { ok: false, sessions: [], error: err instanceof Error ? err.message : String(err) };
      }
    },
    listAllSessions: async (workspaceNames) => {
      try {
        const activeWs = getCurrentWorkspaceId();
        const saved = readSavedWebWorkspaces();
        const savedNames = new Map(saved.map((w) => [w.workspaceId, w.workspaceName || w.workspaceId]));
        const baseIds = session.workspaceId
          ? (canAccessGlobal ? ['__global_chat__', session.workspaceId] : [session.workspaceId])
          : [
              ...(canAccessGlobal ? ['__global_chat__'] : []),
              ...Object.keys(workspaceNames ?? {}),
              ...(activeWs ? [activeWs] : []),
            ];
        const scopeIds = Array.from(new Set([...baseIds, ...saved.map((w) => w.workspaceId)])).filter(Boolean);
        const groups: CrossWorkspaceSessionGroup[] = [];
        await Promise.all(
          scopeIds.map(async (scopeId) => {
            try {
              const scopeStorage = await getStorageForScope(scopeId);
              const sessions = await listScopeSessions(scopeStorage, scopeId);
              if (sessions.length > 0 || scopeId === activeWs) {
                groups.push({
                  workspaceId: scopeId,
                  workspaceName: workspaceNames?.[scopeId] || savedNames.get(scopeId) || scopeId,
                  sessions,
                });
              }
            } catch {
              // Skip scopes inaccessible to the current token or without conversations yet.
            }
          }),
        );
        return { ok: true, groups };
      } catch (err) {
        return { ok: false, groups: [], error: err instanceof Error ? err.message : String(err) };
      }
    },
    getCurrentSession: async (scopeRef) => {
      try {
        const scopeId = scopeIdFromRef(scopeRef, getCurrentWorkspaceId());
        if (!canAccessScope(scopeId)) return { ok: true, sessionId: null };
        const storage = await getStorageForScope(scopeId);
        const scope = await storage.conversationScopes.read(scopeId);
        if (scope?.currentSessionId) return { ok: true, sessionId: scope.currentSessionId };
        const page = await storage.conversations.list(scopeId, { limit: 1 });
        return { ok: true, sessionId: page.items[0]?.sessionId ?? getOrMintDraftSession(scopeId) };
      } catch (err) {
        return { ok: false, sessionId: null, error: err instanceof Error ? err.message : String(err) };
      }
    },
    getHistory: async (scopeRef) => {
      try {
        const scopeId = scopeIdFromRef(scopeRef, getCurrentWorkspaceId());
        if (!canAccessScope(scopeId)) {
          return { ok: true, messages: [], activeSessionId: null };
        }
        const storage = await getStorageForScope(scopeId);
        const { sessionId: activeId, page } = await displayReader.readActive(storage, scopeId);
        if (!activeId) return { ok: true, messages: [], activeSessionId: getOrMintDraftSession(scopeId) };
        return { ok: true, ...page, activeSessionId: activeId };
      } catch {
        return { ok: true, messages: [], activeSessionId: null };
      }
    },
    loadSession: async (scopeRef, sessionId) => {
      try {
        const scopeId = scopeIdFromRef(scopeRef, getCurrentWorkspaceId());
        if (!canAccessScope(scopeId)) {
          return { ok: true, messages: [], activeSessionId: sessionId };
        }
        const storage = await getStorageForScope(scopeId);
        const page = await displayReader.read(storage, scopeId, sessionId);
        if (page.totalMessages !== undefined && session.role !== 'viewer') {
          void commitScopePointer(storage, scopeId, sessionId);
        }
        return { ok: true, ...page, activeSessionId: sessionId };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    loadEarlierMessages: async (scopeRef, sessionId, beforePosition, limit) => {
      try {
        const scopeId = scopeIdFromRef(scopeRef, getCurrentWorkspaceId());
        if (!canAccessScope(scopeId)) {
          return { ok: true, messages: [], firstPosition: 0, hasMore: false };
        }
        const storage = await getStorageForScope(scopeId);
        const page = await displayReader.readEarlier(storage, scopeId, sessionId, beforePosition, limit);
        return { ok: true, ...page };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    renameSession: async (scopeRef, sessionId, title) => {
      const scopeId = scopeIdFromRef(scopeRef, getCurrentWorkspaceId());
      const trimmed = title.trim().slice(0, 120);
      if (!trimmed) return { ok: false, error: 'Title cannot be empty.' };
      return updateSessionMetadata(scopeId, sessionId, (prev) => {
        const prevSession =
          prev.session && typeof prev.session === 'object' && !Array.isArray(prev.session)
            ? (prev.session as Record<string, unknown>)
            : {};
        return {
          ...prev,
          title: trimmed,
          session: { ...prevSession, title: trimmed },
        };
      });
    },
    setSessionPinned: async (scopeRef, sessionId, pinned) => {
      const scopeId = scopeIdFromRef(scopeRef, getCurrentWorkspaceId());
      return updateSessionMetadata(scopeId, sessionId, (prev) => ({
        ...prev,
        pinned: Boolean(pinned),
      }));
    },
    deleteSession: async (scopeRef, sessionId) => {
      if (session.role === 'viewer') {
        return { ok: false, error: 'Read-only viewer role cannot delete sessions.' };
      }
      try {
        const scopeId = scopeIdFromRef(scopeRef, getCurrentWorkspaceId());
        if (!canAccessScope(scopeId)) {
          return { ok: false, error: 'Session is outside the accessible workspace.' };
        }
        const storage = await getStorage();
        const existing = storage.conversations.readTail
          ? await storage.conversations.readTail(scopeId, sessionId, { tailLimit: 1 })
          : await storage.conversations.read(scopeId, sessionId);
        if (existing) {
          await storage.conversations.remove(scopeId, sessionId, existing.revision);
        }
        invalidateSessionList(scopeId);
        displayReader.invalidate(scopeId, sessionId);
        const remaining = await listScopeSessions(storage, scopeId);
        const nextActive = remaining[0]?.sessionId ?? null;
        await commitScopePointer(storage, scopeId, nextActive);
        const page = nextActive
          ? await displayReader.read(storage, scopeId, nextActive).catch(() => ({ messages: [], hasMore: false }))
          : { messages: [], hasMore: false };
        return {
          ok: true,
          activeSessionId: nextActive ?? getOrMintDraftSession(scopeId),
          ...page,
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    branchSession: async (scopeRef, fromIndex, sourceSessionId) => {
      if (session.role === 'viewer') {
        return { ok: false, error: 'Read-only viewer role cannot branch sessions.' };
      }
      try {
        const scopeId = scopeIdFromRef(scopeRef, getCurrentWorkspaceId());
        if (!canAccessScope(scopeId)) {
          return { ok: false, error: 'Session is outside the accessible workspace.' };
        }
        const storage = await getStorage();
        const scope = await storage.conversationScopes.read(scopeId).catch(() => null);
        const resolvedSourceId = sourceSessionId || scope?.currentSessionId || null;
        if (!resolvedSourceId) {
          return { ok: false, error: 'No source session available to branch.' };
        }
        const source = await storage.conversations.read(scopeId, resolvedSourceId);
        const sourceMessages = source ? extractConversationMessages(source as unknown as { messages?: unknown[] }) : [];
        const absoluteIndex = displayReader.getWindowOffset(scopeId, resolvedSourceId) + fromIndex;
        const cutoff = Math.max(0, Math.min(absoluteIndex, sourceMessages.length));
        const branchedMessages = sourceMessages.slice(0, cutoff);
        const newId = mintSessionId();
        const now = Date.now();
        const nowIso = new Date(now).toISOString();
        const prevMeta = (source?.metadata ?? {}) as Record<string, unknown>;
        const baseTitle = typeof prevMeta.title === 'string' && prevMeta.title.trim()
          ? prevMeta.title.trim()
          : branchedMessages[0]?.content?.slice(0, 60) || 'Branched chat';
        const title = `${baseTitle} (branch)`.slice(0, 120);
        const lastContent = branchedMessages[branchedMessages.length - 1]?.content ?? '';
        await storage.conversations.commit({
          scopeId,
          sessionId: newId,
          expectedRevision: null,
          metadata: {
            session: { sessionId: newId, workspaceId: scopeId, startedAt: nowIso, title },
            title,
            date: nowIso.slice(0, 10),
            updatedAt: now,
            messageCount: branchedMessages.length,
            preview: lastContent.slice(0, 120),
          },
          replaceMessages: toEntityRecords(branchedMessages),
        });
        await commitScopePointer(storage, scopeId, newId);
        return {
          ok: true,
          sourceSessionId: resolvedSourceId,
          activeSessionId: newId,
          messages: branchedMessages,
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    rewindMessages: async (scopeRef, fromIndex) => {
      if (session.role === 'viewer') {
        return { ok: false, error: 'Read-only viewer role cannot modify sessions.' };
      }
      try {
        const scopeId = scopeIdFromRef(scopeRef, getCurrentWorkspaceId());
        if (!canAccessScope(scopeId)) {
          return { ok: false, error: 'Session is outside the accessible workspace.' };
        }
        const storage = await getStorage();
        const scope = await storage.conversationScopes.read(scopeId).catch(() => null);
        const activeId = scope?.currentSessionId;
        if (!activeId) return { ok: true };
        const conv = await storage.conversations.read(scopeId, activeId);
        if (!conv) return { ok: true };
        const messages = extractConversationMessages(conv as unknown as { messages?: unknown[] });
        const absoluteIndex = displayReader.getWindowOffset(scopeId, activeId) + fromIndex;
        const kept = messages.slice(0, Math.max(0, Math.min(absoluteIndex, messages.length)));
        const prevMeta = (conv.metadata ?? {}) as Record<string, unknown>;
        await storage.conversations.commit({
          scopeId,
          sessionId: activeId,
          expectedRevision: conv.revision,
          metadata: {
            ...prevMeta,
            updatedAt: Date.now(),
            messageCount: kept.length,
            preview: (kept[kept.length - 1]?.content ?? '').slice(0, 120),
          } as JsonObject,
          replaceMessages: toEntityRecords(kept),
        });
        displayReader.invalidate(scopeId, activeId);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    searchSessions: (query, limit = 10, mode = 'title') =>
      searchWebSessions(
        {
          session,
          canAccessGlobal,
          getCurrentWorkspaceId,
          listWorkspaces,
          getStorageForScope,
          listScopeSessions,
        },
        query,
        limit,
        mode,
      ),
    loadCrossWorkspaceSession: async (_targetWorkspaceId, sourceWorkspaceId, sessionId) => {
      try {
        if (!canAccessScope(sourceWorkspaceId) && !findSavedWorkspace(sourceWorkspaceId)) {
          return { ok: false, error: 'Source workspace is outside the current sign-in.' };
        }
        const scopeStorage = await getStorageForScope(sourceWorkspaceId);
        const page = await displayReader.read(scopeStorage, sourceWorkspaceId, sessionId);
        return { ok: true, ...page };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}
