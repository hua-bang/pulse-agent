import type { AgentScope } from '../../../../../shared/agent-chat';
import type { AgentApi } from '../../../../../shared/api/agent-chat';
import type {
  McpAppEntrypointListing,
  McpAppEntrypointOpenResult,
  McpAppToolCallResponse,
} from '../../../../../shared/mcp-apps';
import type { WebHostAuthSession } from '../types';

async function fetchMcpJson<T>(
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

function scopeWorkspaceId(
  scope: AgentScope,
  getCurrentWorkspaceId: () => string | undefined,
  session: WebHostAuthSession,
): string {
  if (scope.kind === 'global') return '__global_chat__';
  if (scope.kind === 'workspace' && scope.workspaceId?.trim()) return scope.workspaceId.trim();
  return getCurrentWorkspaceId() || session.workspaceId || '';
}

/**
 * Web/H5 implementation of `CanvasWorkspaceApi['agent']['mcpApps']` backed by
 * `vps-daemon`'s `/v1/mcp-apps/*` endpoints.
 */
export function createWebMcpAppsClient(
  session: WebHostAuthSession,
  getCurrentWorkspaceId: () => string | undefined,
): AgentApi['mcpApps'] {
  return {
    listEntrypoints: async (scope, kind) => {
      try {
        const ws = scopeWorkspaceId(scope, getCurrentWorkspaceId, session);
        const params = new URLSearchParams();
        if (ws) params.set('workspaceId', ws);
        if (kind) params.set('kind', kind);
        const { ok, body } = await fetchMcpJson<{
          ok?: boolean;
          value?: McpAppEntrypointListing[];
          error?: string;
        }>(session, `/v1/mcp-apps/entrypoints?${params.toString()}`);
        if (!ok || !body.ok) return { ok: false, error: body.error || 'Failed to list MCP Apps' };
        return { ok: true, value: Array.isArray(body.value) ? body.value : [] };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    openEntrypoint: async (scope, serverName, toolName) => {
      try {
        const ws = scopeWorkspaceId(scope, getCurrentWorkspaceId, session);
        const { ok, body } = await fetchMcpJson<McpAppEntrypointOpenResult>(
          session,
          '/v1/mcp-apps/open-entrypoint',
          {
            method: 'POST',
            body: JSON.stringify({ workspaceId: ws, serverName, toolName }),
          },
        );
        if (!ok || !body.ok) {
          return { ok: false, error: body.error || 'Failed to open MCP App entrypoint' };
        }
        return body;
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    listResources: async (scope, serverName, cursor) => {
      try {
        const ws = scopeWorkspaceId(scope, getCurrentWorkspaceId, session);
        const params = new URLSearchParams({ serverName });
        if (ws) params.set('workspaceId', ws);
        if (cursor) params.set('cursor', cursor);
        const { ok, body } = await fetchMcpJson<{
          ok?: boolean;
          value?: unknown;
          error?: string;
        }>(session, `/v1/mcp-apps/resources?${params.toString()}`);
        if (!ok || !body.ok) return { ok: false, error: body.error || 'Failed to list MCP resources' };
        return { ok: true, value: body.value };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    readResource: async (scope, serverName, uri) => {
      try {
        const ws = scopeWorkspaceId(scope, getCurrentWorkspaceId, session);
        const { ok, body } = await fetchMcpJson<{
          ok?: boolean;
          value?: unknown;
          error?: string;
        }>(session, '/v1/mcp-apps/resource', {
          method: 'POST',
          body: JSON.stringify({ workspaceId: ws, serverName, uri }),
        });
        if (!ok || !body.ok) return { ok: false, error: body.error || 'Failed to read MCP resource' };
        return { ok: true, value: body.value };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    callTool: async (scope, serverName, toolName, args) => {
      try {
        const ws = scopeWorkspaceId(scope, getCurrentWorkspaceId, session);
        const { ok, body } = await fetchMcpJson<McpAppToolCallResponse>(
          session,
          '/v1/mcp-apps/call-tool',
          {
            method: 'POST',
            body: JSON.stringify({ workspaceId: ws, serverName, toolName, args }),
          },
        );
        if (!ok || !body.ok) {
          return { ok: false, error: body.error || 'Failed to call MCP tool' };
        }
        return body;
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    openNodeContext: async () => ({ ok: false, error: 'Node context is not supported in Web mode' }),
    updateNodeContext: async () => ({ ok: true }),
    closeNodeContext: async () => ({ ok: true }),
  };
}
