import type { ReferenceEntry, ReferencesApi } from '../../../../../shared/references';
import type { WebHostAuthSession } from '../types';

/**
 * Web/H5 implementation of `CanvasWorkspaceApi['references']` backed by
 * `vps-daemon`'s `/v1/references` endpoints.
 */
export function createWebReferencesClient(
  session: WebHostAuthSession,
  getCurrentWorkspaceId: () => string | undefined,
): ReferencesApi {
  const resolveWs = (workspaceId: string): string =>
    workspaceId.trim() || getCurrentWorkspaceId() || session.workspaceId || '';

  return {
    list: async (workspaceId) => {
      try {
        const ws = resolveWs(workspaceId);
        if (!ws) return { ok: true, references: [] };
        const res = await fetch(
          `${session.endpoint}/v1/references?workspaceId=${encodeURIComponent(ws)}`,
          { headers: { Authorization: `Bearer ${session.token}` } },
        );
        const body = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          references?: ReferenceEntry[];
          error?: string;
        };
        if (!res.ok || !body.ok) {
          return { ok: false, error: body.error || 'Failed to load references' };
        }
        return { ok: true, references: Array.isArray(body.references) ? body.references : [] };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    save: async (workspaceId, references) => {
      try {
        const ws = resolveWs(workspaceId);
        const res = await fetch(`${session.endpoint}/v1/references`, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${session.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ workspaceId: ws, references }),
        });
        const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
        if (!res.ok || !body.ok) {
          return { ok: false, error: body.error || 'Failed to save references' };
        }
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}
