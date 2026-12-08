import { scopeSessionStoreId } from '../../../shared/agent-chat';
import { SessionStore } from './store/session-store';
import type { AgentScope, CanvasAgentSession } from '../types';

interface SessionPointerAgent {
  getCurrentSessionId(): string | null;
  loadSession(sessionId: string): Promise<CanvasAgentSession | null>;
  readSessionById?(sessionId: string, refreshIfClean?: boolean): Promise<CanvasAgentSession | null>;
}

export async function loadCanvasAgentSessionFromStore(scope: AgentScope, sessionId: string) {
  const store = new SessionStore(scopeSessionStoreId(scope), scope);
  const session = await store.loadSession(sessionId);
  const activeSessionId = store.getCurrentSession()?.sessionId
    ?? (session ? null : await store.readCurrentSessionId());
  return { session, activeSessionId };
}

/** Create the next durable conversation without starting the tool-capable Agent. */
export async function startCanvasAgentSessionInStore(
  scope: AgentScope,
  isRunning: (sessionId: string | null) => boolean = () => false,
): Promise<string | null> {
  const store = new SessionStore(scopeSessionStoreId(scope), scope);
  // Preserve an already-empty draft, matching the live Agent's store behavior,
  // unless a turn accepted for it is still running.
  const current = await store.restoreCurrentSession();
  await store.startSession({ keepCurrent: isRunning(current?.sessionId ?? null) });
  return store.getCurrentSession()?.sessionId ?? null;
}

export async function reconcileAgentWithStoredSession(
  scope: AgentScope,
  agent: SessionPointerAgent,
  canRefreshCurrent = true,
): Promise<void> {
  const currentSessionId = await SessionStore.readCurrentSessionId(scopeSessionStoreId(scope));
  if (!currentSessionId) return;
  if (agent.getCurrentSessionId() === currentSessionId) {
    if (canRefreshCurrent) await agent.readSessionById?.(currentSessionId, true);
    return;
  }
  const loaded = await agent.loadSession(currentSessionId);
  if (!loaded || agent.getCurrentSessionId() !== currentSessionId) {
    throw new Error(`Could not reconcile Agent to durable session ${currentSessionId}`);
  }
}
