import type {
  AgentRoleDefinition,
  AgentRoleLibrarySettings,
  AgentRolesApi,
} from '../../../../../shared/agent-roles';
import type { CanvasWorkspaceApi } from '../../../../../shared/api/workspace-api';
import type { CodexSessionIndexEntry, CodexThreadMatch } from '../../../../../shared/codex-sessions';
import type { WebHostAuthSession } from '../types';

async function fetchJson<T>(
  session: WebHostAuthSession,
  path: string,
  init?: RequestInit,
): Promise<{ ok: boolean; body: T }> {
  const res = await fetch(`${session.endpoint}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${session.token}`,
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const body = (await res.json().catch(() => ({}))) as T;
  return { ok: res.ok, body };
}

/**
 * Web/H5 implementation of `CanvasWorkspaceApi['agentRoles']` backed by
 * `vps-daemon`'s `/v1/agent-roles*` endpoints.
 */
export function createWebAgentRolesClient(session: WebHostAuthSession): AgentRolesApi {
  return {
    list: async () => {
      try {
        const { ok, body } = await fetchJson<{
          ok?: boolean;
          roles?: AgentRoleDefinition[];
          error?: string;
        }>(session, '/v1/agent-roles');
        if (!ok || !body.ok) return { ok: false, error: body.error || 'Failed to list agent roles' };
        return { ok: true, roles: Array.isArray(body.roles) ? body.roles : [] };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    save: async (input) => {
      try {
        const { ok, body } = await fetchJson<{
          ok?: boolean;
          role?: AgentRoleDefinition;
          error?: string;
        }>(session, '/v1/agent-roles', {
          method: 'POST',
          body: JSON.stringify(input),
        });
        if (!ok || !body.ok || !body.role) {
          return { ok: false, error: body.error || 'Failed to save agent role' };
        }
        return { ok: true, role: body.role };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    remove: async (id) => {
      try {
        const { ok, body } = await fetchJson<{
          ok?: boolean;
          removed?: boolean;
          error?: string;
        }>(session, `/v1/agent-roles/${encodeURIComponent(id)}`, { method: 'DELETE' });
        if (!ok || !body.ok) return { ok: false, error: body.error || 'Failed to remove role' };
        return { ok: true, removed: Boolean(body.removed) };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    getSettings: async () => {
      try {
        const { ok, body } = await fetchJson<{
          ok?: boolean;
          settings?: AgentRoleLibrarySettings;
          error?: string;
        }>(session, '/v1/agent-roles/settings');
        if (!ok || !body.ok || !body.settings) {
          return { ok: false, error: body.error || 'Failed to load role settings' };
        }
        return { ok: true, settings: body.settings };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    saveSettings: async (settings) => {
      try {
        const { ok, body } = await fetchJson<{
          ok?: boolean;
          settings?: AgentRoleLibrarySettings;
          error?: string;
        }>(session, '/v1/agent-roles/settings', {
          method: 'PUT',
          body: JSON.stringify(settings),
        });
        if (!ok || !body.ok || !body.settings) {
          return { ok: false, error: body.error || 'Failed to save role settings' };
        }
        return { ok: true, settings: body.settings };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    externalProbe: async () => ({
      ok: false,
      error: 'External CLI probe is not available in Web mode',
    }),
  };
}

/**
 * Web/H5 implementation of `CanvasWorkspaceApi['codexSessions']` backed by
 * `vps-daemon`'s `/v1/codex-sessions*` endpoints.
 */
export function createWebCodexSessionsClient(
  session: WebHostAuthSession,
): CanvasWorkspaceApi['codexSessions'] {
  return {
    list: async (payload) => {
      try {
        const query = payload?.updatedAfter
          ? `?updatedAfter=${encodeURIComponent(payload.updatedAfter)}`
          : '';
        const { ok, body } = await fetchJson<{
          ok?: boolean;
          sessions?: CodexSessionIndexEntry[];
          error?: string;
        }>(session, `/v1/codex-sessions${query}`);
        if (!ok || !body.ok) {
          return { ok: false, error: body.error || 'Failed to list Codex sessions' };
        }
        return { ok: true, sessions: Array.isArray(body.sessions) ? body.sessions : [] };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    findByMarker: async (payload) => {
      try {
        const { ok, body } = await fetchJson<{
          ok?: boolean;
          session?: CodexThreadMatch;
          ambiguous?: boolean;
          error?: string;
        }>(session, '/v1/codex-sessions/find-by-marker', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        if (!ok || !body.ok) {
          return { ok: false, error: body.error || 'Failed to find Codex thread' };
        }
        return {
          ok: true,
          ...(body.session ? { session: body.session } : {}),
          ...(body.ambiguous ? { ambiguous: true } : {}),
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}

/**
 * Web/H5 implementation of `CanvasWorkspaceApi['agySessions']` backed by
 * `vps-daemon`'s `/v1/agy-sessions*` endpoints.
 */
export function createWebAgySessionsClient(
  session: WebHostAuthSession,
): CanvasWorkspaceApi['agySessions'] {
  return {
    prepare: async (payload) => {
      try {
        const { ok, body } = await fetchJson<
          Awaited<ReturnType<CanvasWorkspaceApi['agySessions']['prepare']>>
        >(session, '/v1/agy-sessions/prepare', {
          method: 'POST',
          body: JSON.stringify(payload?.cwd ? { cwd: payload.cwd } : {}),
        });
        if (!ok || !body.ok) {
          return { ok: false, error: body.error || 'Failed to prepare AGY session capture' };
        }
        return {
          ok: true,
          ...(body.baseline ? { baseline: body.baseline } : {}),
          ...(body.hook ? { hook: body.hook } : {}),
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    findByToken: async (payload) => {
      try {
        const { ok, body } = await fetchJson<
          Awaited<ReturnType<CanvasWorkspaceApi['agySessions']['findByToken']>>
        >(session, '/v1/agy-sessions/find-by-token', {
          method: 'POST',
          body: JSON.stringify({
            token: payload.token,
            ...(payload.consume !== undefined ? { consume: payload.consume } : {}),
          }),
        });
        if (!ok || !body.ok) {
          return { ok: false, error: body.error || 'Failed to find AGY session' };
        }
        return {
          ok: true,
          ...(body.session ? { session: body.session } : {}),
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    detectNew: async (payload) => {
      try {
        const { ok, body } = await fetchJson<
          Awaited<ReturnType<CanvasWorkspaceApi['agySessions']['detectNew']>>
        >(session, '/v1/agy-sessions/detect-new', {
          method: 'POST',
          body: JSON.stringify({
            baselineIds: payload.baselineIds,
            ...(payload.baselineLastConversationId
              ? { baselineLastConversationId: payload.baselineLastConversationId }
              : {}),
            launchStartedAtMs: payload.launchStartedAtMs,
            ...(payload.cwd ? { cwd: payload.cwd } : {}),
          }),
        });
        if (!ok || !body.ok) {
          return { ok: false, error: body.error || 'Failed to detect AGY session' };
        }
        return {
          ok: true,
          ...(body.session ? { session: body.session } : {}),
          ...(body.ambiguous ? { ambiguous: true } : {}),
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}

export function createWebRolesAndSessionsClients(
  session: WebHostAuthSession,
): Pick<CanvasWorkspaceApi, 'agentRoles' | 'codexSessions' | 'agySessions'> {
  return {
    agentRoles: createWebAgentRolesClient(session),
    codexSessions: createWebCodexSessionsClient(session),
    agySessions: createWebAgySessionsClient(session),
  };
}
