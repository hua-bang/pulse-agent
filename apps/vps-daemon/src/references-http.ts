import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ReferenceEntry, ReferenceStore } from '@pulse-coder/storage/references';
import { readJsonBody, sendJson } from './auth.js';
import { canWriteWorkspace, isSafeWorkspaceId, type AuthPrincipal } from './shares.js';

function resolveRefScope(principal: AuthPrincipal, rawWorkspaceId?: string): string | null {
  const candidate = rawWorkspaceId?.trim() || '';
  if (principal.kind === 'share') {
    const tokenWs = principal.share.workspaceId;
    if (candidate && candidate !== tokenWs) return null;
    return isSafeWorkspaceId(tokenWs) ? tokenWs : null;
  }
  if (!candidate || !isSafeWorkspaceId(candidate)) return null;
  return candidate;
}

/**
 * Thin HTTP route adapter over `@pulse-coder/storage/references`.
 * Exposes `GET /v1/references?workspaceId=...` and `PUT /v1/references`.
 */
export async function handleReferencesRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  principal: AuthPrincipal,
  referenceStore: ReferenceStore,
): Promise<boolean> {
  if (url.pathname !== '/v1/references') return false;

  try {
    if (req.method === 'GET') {
      const wsId = resolveRefScope(principal, url.searchParams.get('workspaceId') ?? undefined);
      if (!wsId) {
        sendJson(res, 403, { ok: false, code: 'forbidden', error: 'Invalid or forbidden workspaceId' });
        return true;
      }
      const references = await referenceStore.list(wsId);
      sendJson(res, 200, { ok: true, references });
      return true;
    }

    if (req.method === 'PUT') {
      if (!canWriteWorkspace(principal)) {
        sendJson(res, 403, { ok: false, code: 'forbidden', error: 'Editor or collaborator role required' });
        return true;
      }
      const body = await readJsonBody<{ workspaceId?: string; references?: ReferenceEntry[] }>(req);
      const wsId = resolveRefScope(principal, body.workspaceId ?? url.searchParams.get('workspaceId') ?? undefined);
      if (!wsId) {
        sendJson(res, 403, { ok: false, code: 'forbidden', error: 'Invalid or forbidden workspaceId' });
        return true;
      }
      if (!Array.isArray(body.references)) {
        sendJson(res, 400, { ok: false, error: 'references array is required' });
        return true;
      }
      await referenceStore.save(wsId, body.references);
      sendJson(res, 200, { ok: true });
      return true;
    }

    return false;
  } catch (err) {
    sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    return true;
  }
}
