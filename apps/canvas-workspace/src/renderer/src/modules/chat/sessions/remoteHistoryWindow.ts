import { useSyncExternalStore } from 'react';
import { scopeSessionStoreId } from '../../../../../shared/agent-chat';
import type { AgentScope } from '../../../types';
import { prependConversationMessages } from '../runtime/conversationStore';

export interface RemoteHistoryWindowSnapshot {
  firstPosition: number;
  hasMore: boolean;
  loading: boolean;
}

interface RemoteHistoryWindowState extends RemoteHistoryWindowSnapshot {
  scope: AgentScope;
  storeId: string;
  sessionId: string;
}

const windows = new Map<string, RemoteHistoryWindowState>();
const snapshots = new Map<string, RemoteHistoryWindowSnapshot>();
const listeners = new Map<string, Set<() => void>>();

function notify(sessionId: string): void {
  snapshots.delete(sessionId);
  for (const listener of listeners.get(sessionId) ?? []) {
    listener();
  }
}

export function setRemoteHistoryWindow(
  sessionId: string,
  scope: AgentScope,
  page: { firstPosition?: number; hasMore?: boolean },
): void {
  if (!page.hasMore || typeof page.firstPosition !== 'number' || page.firstPosition <= 0) {
    if (windows.delete(sessionId)) notify(sessionId);
    return;
  }
  windows.set(sessionId, {
    scope,
    storeId: scopeSessionStoreId(scope),
    sessionId,
    firstPosition: page.firstPosition,
    hasMore: true,
    loading: false,
  });
  notify(sessionId);
}

function getSnapshot(sessionId: string | undefined): RemoteHistoryWindowSnapshot | null {
  if (!sessionId) return null;
  const cached = snapshots.get(sessionId);
  if (cached) return cached;
  const state = windows.get(sessionId);
  if (!state) return null;
  const snap: RemoteHistoryWindowSnapshot = {
    firstPosition: state.firstPosition,
    hasMore: state.hasMore,
    loading: state.loading,
  };
  snapshots.set(sessionId, snap);
  return snap;
}

export function useRemoteHistoryWindow(
  sessionId: string | undefined,
): RemoteHistoryWindowSnapshot | null {
  return useSyncExternalStore(
    (listener) => {
      if (!sessionId) return () => {};
      let set = listeners.get(sessionId);
      if (!set) {
        set = new Set();
        listeners.set(sessionId, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
        if (set && set.size === 0) listeners.delete(sessionId);
      };
    },
    () => getSnapshot(sessionId),
    () => null,
  );
}

export async function loadEarlierRemoteHistory(sessionId: string, limit = 40): Promise<number> {
  const current = windows.get(sessionId);
  const fetcher = window.canvasWorkspace?.agent?.loadEarlierMessages;
  if (!current || !current.hasMore || current.loading || !fetcher) return 0;

  windows.set(sessionId, { ...current, loading: true });
  notify(sessionId);
  try {
    const result = await fetcher({ scope: current.scope }, sessionId, current.firstPosition, limit);
    const latest = windows.get(sessionId);
    if (!latest || latest.firstPosition !== current.firstPosition) return 0;
    if (!result.ok || !Array.isArray(result.messages)) {
      windows.set(sessionId, { ...latest, loading: false });
      notify(sessionId);
      return 0;
    }
    if (result.messages.length > 0) {
      prependConversationMessages({ storeId: latest.storeId, sessionId }, result.messages);
    }
    const nextPos = typeof result.firstPosition === 'number' ? result.firstPosition : 0;
    const nextHasMore = Boolean(result.hasMore) && nextPos > 0;
    if (!nextHasMore) {
      windows.delete(sessionId);
    } else {
      windows.set(sessionId, {
        ...latest,
        firstPosition: nextPos,
        hasMore: true,
        loading: false,
      });
    }
    notify(sessionId);
    return result.messages.length;
  } catch {
    const latest = windows.get(sessionId);
    if (latest) {
      windows.set(sessionId, { ...latest, loading: false });
      notify(sessionId);
    }
    return 0;
  }
}
