import type { Artifact, ArtifactSummary, ArtifactsApi } from '../../../../../shared/api/artifacts';
import type { WebHostAuthSession } from '../types';

export interface ArtifactChangePayload {
  workspaceId: string;
  artifactId: string;
  kind: 'create' | 'update' | 'delete';
}

async function fetchArtifactJson<T>(
  session: WebHostAuthSession,
  path: string,
  init?: RequestInit,
): Promise<{ ok: boolean; status: number; body: T }> {
  const res = await fetch(`${session.endpoint}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${session.token}`,
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const body = (await res.json().catch(() => ({}))) as T;
  return { ok: res.ok, status: res.status, body };
}

/**
 * Web/H5 implementation of `CanvasWorkspaceApi['artifacts']` backed by
 * `vps-daemon`'s `/v1/artifacts` REST routes and SSE change notifications.
 */
export function createWebArtifactsClient(
  session: WebHostAuthSession,
  getCurrentWorkspaceId: () => string | undefined,
): {
  artifacts: ArtifactsApi;
  emitChange: (event: ArtifactChangePayload) => void;
  handleSseEvent: (raw: unknown) => boolean;
} {
  const listeners = new Set<(event: ArtifactChangePayload) => void>();

  const emitChange = (event: ArtifactChangePayload): void => {
    for (const cb of listeners) {
      try {
        cb(event);
      } catch {
        // Isolate subscriber errors.
      }
    }
  };

  const handleSseEvent = (raw: unknown): boolean => {
    const ev = raw as {
      domain?: string;
      workspaceId?: string;
      artifactId?: string;
      kind?: 'create' | 'update' | 'delete';
    };
    if (ev?.domain !== 'artifact' || !ev.workspaceId || !ev.artifactId || !ev.kind) {
      return false;
    }
    emitChange({ workspaceId: ev.workspaceId, artifactId: ev.artifactId, kind: ev.kind });
    return true;
  };

  const resolveWs = (workspaceId: string): string =>
    workspaceId.trim() || getCurrentWorkspaceId() || session.workspaceId || '';

  const artifacts: ArtifactsApi = {
    list: async (workspaceId) => {
      try {
        const ws = resolveWs(workspaceId);
        if (!ws) return { ok: true, artifacts: [] };
        const { ok, body } = await fetchArtifactJson<{
          ok?: boolean;
          artifacts?: Artifact[];
          error?: string;
        }>(session, `/v1/artifacts?workspaceId=${encodeURIComponent(ws)}`);
        if (!ok || !body.ok) return { ok: false, error: body.error || 'Failed to list artifacts' };
        return { ok: true, artifacts: Array.isArray(body.artifacts) ? body.artifacts : [] };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    listAll: async () => {
      try {
        const { ok, body } = await fetchArtifactJson<{
          ok?: boolean;
          artifacts?: ArtifactSummary[];
          error?: string;
        }>(session, '/v1/artifacts');
        if (!ok || !body.ok) return { ok: false, error: body.error || 'Failed to list all artifacts' };
        return { ok: true, artifacts: Array.isArray(body.artifacts) ? body.artifacts : [] };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    get: async (workspaceId, artifactId) => {
      try {
        const ws = resolveWs(workspaceId);
        const query = ws ? `?workspaceId=${encodeURIComponent(ws)}` : '';
        const { ok, body } = await fetchArtifactJson<{
          ok?: boolean;
          artifact?: Artifact;
          error?: string;
        }>(session, `/v1/artifacts/${encodeURIComponent(artifactId)}${query}`);
        if (!ok || !body.ok || !body.artifact) {
          return { ok: false, error: body.error || 'Artifact not found' };
        }
        return { ok: true, artifact: body.artifact };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    create: async (workspaceId, input) => {
      try {
        const ws = resolveWs(workspaceId);
        const { ok, body } = await fetchArtifactJson<{
          ok?: boolean;
          artifact?: Artifact;
          error?: string;
        }>(session, '/v1/artifacts', {
          method: 'POST',
          body: JSON.stringify({ workspaceId: ws, ...input }),
        });
        if (!ok || !body.ok || !body.artifact) {
          return { ok: false, error: body.error || 'Failed to create artifact' };
        }
        return { ok: true, artifact: body.artifact };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    addVersion: async (workspaceId, artifactId, input) => {
      try {
        const ws = resolveWs(workspaceId);
        const { ok, body } = await fetchArtifactJson<{
          ok?: boolean;
          artifact?: Artifact;
          error?: string;
        }>(session, `/v1/artifacts/${encodeURIComponent(artifactId)}/versions`, {
          method: 'POST',
          body: JSON.stringify({ workspaceId: ws, ...input }),
        });
        if (!ok || !body.ok || !body.artifact) {
          return { ok: false, error: body.error || 'Failed to add artifact version' };
        }
        return { ok: true, artifact: body.artifact };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    update: async (workspaceId, artifactId, patch) => {
      try {
        const ws = resolveWs(workspaceId);
        const { ok, body } = await fetchArtifactJson<{
          ok?: boolean;
          artifact?: Artifact;
          error?: string;
        }>(session, `/v1/artifacts/${encodeURIComponent(artifactId)}`, {
          method: 'PATCH',
          body: JSON.stringify({ workspaceId: ws, ...patch }),
        });
        if (!ok || !body.ok || !body.artifact) {
          return { ok: false, error: body.error || 'Failed to update artifact' };
        }
        return { ok: true, artifact: body.artifact };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    delete: async (workspaceId, artifactId) => {
      try {
        const ws = resolveWs(workspaceId);
        const query = ws ? `?workspaceId=${encodeURIComponent(ws)}` : '';
        const { ok, body } = await fetchArtifactJson<{
          ok?: boolean;
          error?: string;
        }>(session, `/v1/artifacts/${encodeURIComponent(artifactId)}${query}`, {
          method: 'DELETE',
        });
        if (!ok || !body.ok) {
          return { ok: false, error: body.error || 'Failed to delete artifact' };
        }
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    pinToCanvas: async () => ({
      ok: false,
      error: 'Pinning artifacts from Web mode is not yet supported',
    }),

    onChange: (callback) => {
      listeners.add(callback);
      return () => {
        listeners.delete(callback);
      };
    },
  };

  return { artifacts, emitChange, handleSseEvent };
}
