import { useEffect, useMemo, useState } from 'react';
import { scopeSessionStoreId } from '../../../../../shared/agent-chat';
import { conversationKeyId } from '../../../../../shared/conversation-runtime';
import { scopeFromSessionStoreId } from '../target/sessionScope';
import type { AgentScope } from '../../../types';
import {
  readConversationSnapshots,
  useConversationSnapshots,
} from '../runtime/conversationStore';

/** Poll each rail store, retaining the full conversation identity across scopes. */
export function useRunningConversationKeys(
  storeIds: readonly string[],
  pollMs = 4_000,
): Set<string> {
  const storesKey = JSON.stringify([...new Set(storeIds)].sort());
  const stores = useMemo(() => JSON.parse(storesKey) as string[], [storesKey]);
  const [running, setRunning] = useState<Set<string>>(new Set());
  const localSnapshots = useConversationSnapshots();
  const localRunning = useMemo(
    () => new Set(localSnapshots
      .filter(snapshot => snapshot.status === 'running')
      .map(snapshot => conversationKeyId(snapshot.key))),
    [localSnapshots],
  );

  useEffect(() => {
    let cancelled = false;
    const timers = new Map<string, number>();
    setRunning(new Set());
    const clearTimer = (storeId: string) => {
      const id = timers.get(storeId);
      if (id !== undefined) {
        window.clearTimeout(id);
        timers.delete(storeId);
      }
    };
    const isHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
    const poll = async (storeId: string) => {
      clearTimer(storeId);
      if (cancelled || isHidden()) return;
      const agent = window.canvasWorkspace?.agent;
      if (!agent) return;
      const startedSnapshots = new Map(
        readConversationSnapshots(storeId).map(snapshot => [snapshot.key.sessionId, snapshot]),
      );
      const result = await agent
        .getScopeRunningSessions({ scope: scopeFromSessionStoreId(storeId) })
        .catch(() => ({ ok: false, conversationSessionIds: [] as string[] }));
      if (cancelled) return;
      const currentSnapshots = new Map(
        readConversationSnapshots(storeId).map(snapshot => [snapshot.key.sessionId, snapshot]),
      );
      const activeKeys = result.ok
        ? result.conversationSessionIds.filter(sessionId => {
            const started = startedSnapshots.get(sessionId);
            const current = currentSnapshots.get(sessionId);
            return !(current?.status === 'idle' && current !== started);
          }).map(sessionId => conversationKeyId({ storeId, sessionId }))
        : [];
      setRunning(previous => {
        const next = new Set([...previous].filter(key => !key.startsWith(`${storeId}\u0000`)));
        activeKeys.forEach(key => next.add(key));
        return next.size === previous.size && [...next].every(key => previous.has(key))
          ? previous
          : next;
      });
      if (isHidden()) return;
      const delay = activeKeys.length > 0 || pollMs < 1_000 ? pollMs : Math.max(pollMs, 10_000);
      timers.set(storeId, window.setTimeout(() => void poll(storeId), delay));
    };
    const onVisibility = () => {
      if (!isHidden()) stores.forEach(storeId => void poll(storeId));
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }
    stores.forEach(storeId => void poll(storeId));
    return () => {
      cancelled = true;
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
      timers.forEach(id => window.clearTimeout(id));
      timers.clear();
    };
  }, [pollMs, stores]);

  return useMemo(() => new Set([...running, ...localRunning]), [localRunning, running]);
}

/** Single-scope adapter for consumers that only need local session ids. */
export function useScopeRunningSessions(
  scope: AgentScope,
  _scopeKey: string,
  pollMs = 4_000,
): Set<string> {
  const storeId = scopeSessionStoreId(scope);
  const running = useRunningConversationKeys([storeId], pollMs);
  return useMemo(() => {
    const prefix = `${storeId}\u0000`;
    return new Set([...running].filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length)));
  }, [running, storeId]);
}

/** Store-qualified conversation keys currently paused on approval or clarification. */
export function useWaitingClarificationKeys(): Set<string> {
  const snapshots = useConversationSnapshots();
  return useMemo(
    () => new Set(
      snapshots
        .filter((snapshot) => snapshot.clarification !== null)
        .map((snapshot) => conversationKeyId(snapshot.key)),
    ),
    [snapshots],
  );
}
