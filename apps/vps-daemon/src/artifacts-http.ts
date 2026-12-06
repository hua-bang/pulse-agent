import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ArtifactStore, ArtifactType } from '@pulse-coder/storage/artifacts';
import { readJsonBody, sendJson } from './auth.js';
import {
  canUseGlobalChat,
  canWriteWorkspace,
  GLOBAL_CHAT_SCOPE_ID,
  isSafeWorkspaceId,
  resolveStorageScopeId,
  type AuthPrincipal,
} from './shares.js';

const VALID_ARTIFACT_TYPES = new Set<ArtifactType>(['html', 'svg', 'mermaid']);

function resolveArtifactScope(principal: AuthPrincipal, rawWorkspaceId?: string): string | null {
  const candidate = rawWorkspaceId?.trim() || '';
  if (principal.kind === 'share') {
    if (candidate === GLOBAL_CHAT_SCOPE_ID && canUseGlobalChat(principal)) {
      return resolveStorageScopeId(principal, GLOBAL_CHAT_SCOPE_ID);
    }
    const tokenWs = principal.share.workspaceId;
    if (candidate && candidate !== tokenWs) return null;
    return isSafeWorkspaceId(tokenWs) ? tokenWs : null;
  }
  if (!candidate || !isSafeWorkspaceId(candidate)) return null;
  return candidate;
}

/**
 * Thin HTTP route adapter over `@pulse-coder/storage/artifacts`.
 * Exposes `/v1/artifacts` and `/v1/artifacts/:id` with principal scope/role checks.
 */
export async function handleArtifactRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  principal: AuthPrincipal,
  artifactStore: ArtifactStore,
): Promise<boolean> {
  if (url.pathname !== '/v1/artifacts' && !url.pathname.startsWith('/v1/artifacts/')) {
    return false;
  }

  try {
    // GET /v1/artifacts?workspaceId=... (or all scopes for admin when workspaceId omitted)
    if (req.method === 'GET' && url.pathname === '/v1/artifacts') {
      const rawWs = url.searchParams.get('workspaceId')?.trim() || '';
      if (!rawWs && principal.kind === 'admin') {
        const artifacts = await artifactStore.listAll();
        sendJson(res, 200, { ok: true, artifacts });
        return true;
      }
      const wsId = resolveArtifactScope(principal, rawWs);
      if (!wsId) {
        sendJson(res, 403, { ok: false, code: 'forbidden', error: 'Invalid or forbidden workspaceId' });
        return true;
      }
      const list = await artifactStore.list(wsId);
      if (!rawWs) {
        const summaries = list.map((a) => ({
          id: a.id,
          workspaceId: a.workspaceId,
          type: a.type,
          title: a.title,
          versionCount: a.versions.length,
          ...(a.pinnedNodeId ? { pinnedNodeId: a.pinnedNodeId } : {}),
          createdAt: a.createdAt,
          updatedAt: a.updatedAt,
        }));
        sendJson(res, 200, { ok: true, artifacts: summaries });
        return true;
      }
      sendJson(res, 200, { ok: true, artifacts: list });
      return true;
    }

    // POST /v1/artifacts
    if (req.method === 'POST' && url.pathname === '/v1/artifacts') {
      if (!canWriteWorkspace(principal)) {
        sendJson(res, 403, { ok: false, code: 'forbidden', error: 'Editor or collaborator role required' });
        return true;
      }
      const body = await readJsonBody<{
        workspaceId?: string;
        type?: ArtifactType;
        title?: string;
        content?: string;
        prompt?: string;
        source?: { sessionId?: string; messageIndex?: number; origin?: 'agent_tool' | 'inline_promotion' | 'iframe_ai_tab' };
      }>(req);
      const wsId = resolveArtifactScope(principal, body.workspaceId);
      if (!wsId) {
        sendJson(res, 403, { ok: false, code: 'forbidden', error: 'Invalid or forbidden workspaceId' });
        return true;
      }
      if (!body.type || !VALID_ARTIFACT_TYPES.has(body.type) || typeof body.content !== 'string') {
        sendJson(res, 400, { ok: false, error: 'Valid type and content string are required' });
        return true;
      }
      const artifact = await artifactStore.create(wsId, {
        type: body.type,
        title: typeof body.title === 'string' ? body.title : 'Untitled artifact',
        content: body.content,
        ...(typeof body.prompt === 'string' ? { prompt: body.prompt } : {}),
        ...(body.source ? { source: body.source } : {}),
      });
      sendJson(res, 200, { ok: true, artifact });
      return true;
    }

    const versionMatch = /^\/v1\/artifacts\/([^/]+)\/versions$/.exec(url.pathname);
    if (req.method === 'POST' && versionMatch) {
      if (!canWriteWorkspace(principal)) {
        sendJson(res, 403, { ok: false, code: 'forbidden', error: 'Editor or collaborator role required' });
        return true;
      }
      const artifactId = decodeURIComponent(versionMatch[1]);
      const body = await readJsonBody<{ workspaceId?: string; content?: string; prompt?: string }>(req);
      const wsId = resolveArtifactScope(principal, body.workspaceId ?? url.searchParams.get('workspaceId') ?? undefined);
      if (!wsId) {
        sendJson(res, 403, { ok: false, code: 'forbidden', error: 'Invalid or forbidden workspaceId' });
        return true;
      }
      if (typeof body.content !== 'string') {
        sendJson(res, 400, { ok: false, error: 'content string is required' });
        return true;
      }
      const artifact = await artifactStore.addVersion(wsId, artifactId, {
        content: body.content,
        ...(typeof body.prompt === 'string' ? { prompt: body.prompt } : {}),
      });
      if (!artifact) {
        sendJson(res, 404, { ok: false, error: 'Artifact not found' });
        return true;
      }
      sendJson(res, 200, { ok: true, artifact });
      return true;
    }

    const itemMatch = /^\/v1\/artifacts\/([^/]+)$/.exec(url.pathname);
    if (!itemMatch) return false;
    const artifactId = decodeURIComponent(itemMatch[1]);

    if (req.method === 'GET') {
      const wsId = resolveArtifactScope(principal, url.searchParams.get('workspaceId') ?? undefined);
      if (!wsId) {
        sendJson(res, 403, { ok: false, code: 'forbidden', error: 'Invalid or forbidden workspaceId' });
        return true;
      }
      const artifact = await artifactStore.get(wsId, artifactId);
      if (!artifact) {
        sendJson(res, 404, { ok: false, error: 'Artifact not found' });
        return true;
      }
      sendJson(res, 200, { ok: true, artifact });
      return true;
    }

    if (req.method === 'PATCH') {
      if (!canWriteWorkspace(principal)) {
        sendJson(res, 403, { ok: false, code: 'forbidden', error: 'Editor or collaborator role required' });
        return true;
      }
      const body = await readJsonBody<{
        workspaceId?: string;
        title?: string;
        currentVersionId?: string;
        pinnedNodeId?: string;
      }>(req);
      const wsId = resolveArtifactScope(principal, body.workspaceId ?? url.searchParams.get('workspaceId') ?? undefined);
      if (!wsId) {
        sendJson(res, 403, { ok: false, code: 'forbidden', error: 'Invalid or forbidden workspaceId' });
        return true;
      }
      const artifact = await artifactStore.update(wsId, artifactId, {
        ...(typeof body.title === 'string' ? { title: body.title } : {}),
        ...(typeof body.currentVersionId === 'string' ? { currentVersionId: body.currentVersionId } : {}),
        ...(body.pinnedNodeId !== undefined ? { pinnedNodeId: body.pinnedNodeId } : {}),
      });
      if (!artifact) {
        sendJson(res, 404, { ok: false, error: 'Artifact not found' });
        return true;
      }
      sendJson(res, 200, { ok: true, artifact });
      return true;
    }

    if (req.method === 'DELETE') {
      if (!canWriteWorkspace(principal)) {
        sendJson(res, 403, { ok: false, code: 'forbidden', error: 'Editor or collaborator role required' });
        return true;
      }
      const wsId = resolveArtifactScope(principal, url.searchParams.get('workspaceId') ?? undefined);
      if (!wsId) {
        sendJson(res, 403, { ok: false, code: 'forbidden', error: 'Invalid or forbidden workspaceId' });
        return true;
      }
      const deleted = await artifactStore.delete(wsId, artifactId);
      sendJson(res, deleted ? 200 : 404, { ok: deleted });
      return true;
    }

    return false;
  } catch (err) {
    sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    return true;
  }
}
