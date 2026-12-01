import { useEffect, useState } from 'react';
import type { AgentSessionInfo } from '../../types';
import type { MentionSessionRef } from '../../utils/nodeMention';

const EMPTY_SESSIONS: MentionSessionRef[] = [];

function toMentionSessions(
  items: AgentSessionInfo[] | undefined,
  scope: 'workspace' | 'global',
): MentionSessionRef[] {
  if (!Array.isArray(items)) return [];
  return items
    .filter((item) => Boolean(item.sessionId) && (item.messageCount > 0 || Boolean(item.title?.trim())))
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .map((item) => ({
      id: item.sessionId,
      title: item.title?.trim() || item.preview?.trim() || item.sessionId,
      scope,
      messageCount: item.messageCount,
    }));
}

/**
 * Loads mentionable Pulse Agent sessions (current workspace first, then global)
 * only while the terminal @-picker is open so idle terminals pay zero IPC cost.
 */
export function useWorkspaceMentionSessions(
  workspaceId: string | undefined,
  enabled: boolean,
): MentionSessionRef[] {
  const [sessions, setSessions] = useState<MentionSessionRef[]>(EMPTY_SESSIONS);

  useEffect(() => {
    if (!enabled) return undefined;
    const listSessions = window.canvasWorkspace?.agent?.listSessions;
    if (!listSessions) {
      setSessions(EMPTY_SESSIONS);
      return undefined;
    }
    let cancelled = false;
    const requests: Array<Promise<MentionSessionRef[]>> = [];
    if (workspaceId) {
      requests.push(
        listSessions({ scope: { kind: 'workspace', workspaceId } })
          .then((res) => (res.ok ? toMentionSessions(res.sessions, 'workspace') : []))
          .catch(() => []),
      );
    }
    requests.push(
      listSessions({ scope: { kind: 'global' } })
        .then((res) => (res.ok ? toMentionSessions(res.sessions, 'global') : []))
        .catch(() => []),
    );
    void Promise.all(requests).then((batches) => {
      if (cancelled) return;
      const seen = new Set<string>();
      const merged: MentionSessionRef[] = [];
      for (const batch of batches) {
        for (const item of batch) {
          const key = `${item.scope ?? 'workspace'}:${item.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          merged.push(item);
        }
      }
      setSessions(merged);
    });
    return () => {
      cancelled = true;
    };
  }, [enabled, workspaceId]);

  return enabled ? sessions : EMPTY_SESSIONS;
}
