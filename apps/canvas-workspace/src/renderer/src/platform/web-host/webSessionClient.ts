import type { ConversationScopeSnapshot, EntityRecord, JsonObject, PulseStorage } from '@pulse-coder/storage';
import { openRemoteStorage } from '@pulse-coder/storage/remote';
import type {
  AgentChatMessage,
  AgentSessionInfo,
  CrossWorkspaceSessionGroup,
  SessionSearchHit,
} from '../../../../shared/agent-chat';
import type { CanvasWorkspaceApi } from '../../../../shared/api/workspace-api';
import { readSavedWebWorkspaces } from './authGate';
import { extractConversationMessages, scopeIdFromRef } from './remotePaths';
import type { WebHostAuthSession } from './types';

type WebSessionMethods = Pick<
  CanvasWorkspaceApi['agent'],
  | 'listSessions'
  | 'listAllSessions'
  | 'getCurrentSession'
  | 'getHistory'
  | 'loadSession'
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
      pending = openRemoteStorage({ endpoint: savedEp, token: saved.token, timeoutMs: 5_000 }).catch((err) => {
        federatedStorages.delete(key);
        throw err;
      });
      federatedStorages.set(key, pending);
    }
    return pending;
  };

  const commitScopePointer = async (
    storage: PulseStorage,
    scopeId: string,
    nextSessionId: string | null,
    snapshot?: ConversationScopeSnapshot | null,
  ) => {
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
    return allItems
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
      const existing = await storage.conversations.read(scopeId, sessionId);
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
        const scope = await storage.conversationScopes.read(scopeId);
        let activeId = scope?.currentSessionId ?? null;
        if (!activeId) {
          const page = await storage.conversations.list(scopeId, { limit: 1 });
          activeId = page.items[0]?.sessionId ?? null;
        }
        if (!activeId) return { ok: true, messages: [], activeSessionId: getOrMintDraftSession(scopeId) };
        const conv = await storage.conversations.read(scopeId, activeId);
        return {
          ok: true,
          messages: conv ? extractConversationMessages(conv as unknown as { messages?: unknown[] }) : [],
          activeSessionId: activeId,
        };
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
        const [conv, scope] = await Promise.all([
          storage.conversations.read(scopeId, sessionId),
          storage.conversationScopes.read(scopeId),
        ]);
        if (conv && session.role !== 'viewer') await commitScopePointer(storage, scopeId, sessionId, scope);
        return {
          ok: true,
          messages: conv ? extractConversationMessages(conv as unknown as { messages?: unknown[] }) : [],
          activeSessionId: sessionId,
        };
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
        const existing = await storage.conversations.read(scopeId, sessionId);
        if (existing) {
          await storage.conversations.remove(scopeId, sessionId, existing.revision);
        }
        const remaining = await listScopeSessions(storage, scopeId);
        const nextActive = remaining[0]?.sessionId ?? null;
        await commitScopePointer(storage, scopeId, nextActive);
        const nextConv = nextActive ? await storage.conversations.read(scopeId, nextActive).catch(() => null) : null;
        return {
          ok: true,
          activeSessionId: nextActive ?? getOrMintDraftSession(scopeId),
          messages: nextConv ? extractConversationMessages(nextConv as unknown as { messages?: unknown[] }) : [],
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
        const cutoff = Math.max(0, Math.min(fromIndex, sourceMessages.length));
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
        const kept = messages.slice(0, Math.max(0, Math.min(fromIndex, messages.length)));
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
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    searchSessions: async (query, limit = 10, mode = 'title') => {
      const q = query.trim().toLowerCase();
      if (!q) return { ok: true, hits: [] };
      try {
        const activeWs = getCurrentWorkspaceId();
        const known = await listWorkspaces().catch(() => []);
        const wsMap = new Map<string, string>(known.map((w) => [w.id, w.name]));
        if (session.workspaceId) {
          wsMap.clear();
          wsMap.set(session.workspaceId, session.workspaceName || session.workspaceId);
          if (canAccessGlobal) wsMap.set('__global_chat__', 'All workspaces');
        } else if (activeWs && !wsMap.has(activeWs)) {
          wsMap.set(activeWs, activeWs);
        }
        for (const saved of readSavedWebWorkspaces()) {
          if (saved.workspaceId && !wsMap.has(saved.workspaceId)) {
            wsMap.set(saved.workspaceId, saved.workspaceName || saved.workspaceId);
          }
        }
        const hits: Array<SessionSearchHit & { updatedAt: number }> = [];
        for (const [wsId, wsName] of wsMap.entries()) {
          let scopeStorage: PulseStorage;
          let sessions: AgentSessionInfo[];
          try {
            scopeStorage = await getStorageForScope(wsId);
            sessions = await listScopeSessions(scopeStorage, wsId);
          } catch {
            continue;
          }
          for (const entry of sessions) {
            const titleText = `${entry.title ?? ''} ${entry.preview ?? ''} ${wsName}`.toLowerCase();
            let matched = titleText.includes(q);
            let preview = entry.title || entry.preview || '';
            if (!matched && mode === 'content') {
              const conv = await scopeStorage.conversations.read(wsId, entry.sessionId).catch(() => null);
              const messages = conv ? extractConversationMessages(conv as unknown as { messages?: unknown[] }) : [];
              const hitMsg = messages.find((m) => typeof m.content === 'string' && m.content.toLowerCase().includes(q));
              if (hitMsg) {
                matched = true;
                preview = hitMsg.content.trim().slice(0, 120);
              }
            }
            if (matched) {
              hits.push({
                sessionId: entry.sessionId,
                workspaceId: wsId,
                workspaceName: wsName,
                date: entry.date,
                isCurrent: entry.isCurrent,
                messageCount: entry.messageCount,
                preview: preview || entry.sessionId,
                updatedAt: entry.updatedAt ?? 0,
              });
            }
          }
        }
        hits.sort((a, b) => b.updatedAt - a.updatedAt);
        return {
          ok: true,
          hits: hits.slice(0, Math.max(1, limit)).map(({ updatedAt: _u, ...rest }) => rest),
        };
      } catch (err) {
        return { ok: false, hits: [], error: err instanceof Error ? err.message : String(err) };
      }
    },
    loadCrossWorkspaceSession: async (_targetWorkspaceId, sourceWorkspaceId, sessionId) => {
      try {
        if (!canAccessScope(sourceWorkspaceId) && !findSavedWorkspace(sourceWorkspaceId)) {
          return { ok: false, error: 'Source workspace is outside the current sign-in.' };
        }
        const scopeStorage = await getStorageForScope(sourceWorkspaceId);
        const conv = await scopeStorage.conversations.read(sourceWorkspaceId, sessionId);
        return {
          ok: true,
          messages: conv ? extractConversationMessages(conv as unknown as { messages?: unknown[] }) : [],
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}
