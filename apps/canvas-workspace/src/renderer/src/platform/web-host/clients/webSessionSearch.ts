import type { PulseStorage } from '@pulse-coder/storage';
import type { AgentSessionInfo, SessionSearchHit } from '../../../../../shared/agent-chat';
import { readSavedWebWorkspaces } from '../authGate';
import { extractConversationMessages } from '../remotePaths';
import type { WebHostAuthSession } from '../types';

export interface WebSessionSearchDeps {
  session: WebHostAuthSession;
  canAccessGlobal: boolean;
  getCurrentWorkspaceId: () => string | undefined;
  listWorkspaces: () => Promise<Array<{ id: string; name: string }>>;
  getStorageForScope: (scopeId: string) => Promise<PulseStorage>;
  listScopeSessions: (storage: PulseStorage, scopeId: string) => Promise<AgentSessionInfo[]>;
}

export async function searchWebSessions(
  deps: WebSessionSearchDeps,
  query: string,
  limit = 10,
  mode: 'title' | 'content' = 'title',
): Promise<{ ok: boolean; hits: SessionSearchHit[]; error?: string }> {
  const q = query.trim().toLowerCase();
  if (!q) return { ok: true, hits: [] };
  try {
    const activeWs = deps.getCurrentWorkspaceId();
    const known = await deps.listWorkspaces().catch(() => []);
    const wsMap = new Map<string, string>(known.map((w) => [w.id, w.name]));
    if (deps.session.workspaceId) {
      wsMap.clear();
      wsMap.set(deps.session.workspaceId, deps.session.workspaceName || deps.session.workspaceId);
      if (deps.canAccessGlobal) wsMap.set('__global_chat__', 'All workspaces');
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
        scopeStorage = await deps.getStorageForScope(wsId);
        sessions = await deps.listScopeSessions(scopeStorage, wsId);
      } catch {
        continue;
      }
      for (const entry of sessions) {
        const titleText = `${entry.title ?? ''} ${entry.preview ?? ''} ${wsName}`.toLowerCase();
        let matched = titleText.includes(q);
        let preview = entry.title || entry.preview || '';
        if (!matched && mode === 'content') {
          const conv = await scopeStorage.conversations
            .read(wsId, entry.sessionId)
            .catch(() => null);
          const messages = conv
            ? extractConversationMessages(conv as unknown as { messages?: unknown[] })
            : [];
          const hitMsg = messages.find(
            (m) => typeof m.content === 'string' && m.content.toLowerCase().includes(q),
          );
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
}
