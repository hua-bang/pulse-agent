import {
  formatVpsFsPath,
  parseVpsFsPath,
  type DirEntry,
  type FileCreateEntryRequest,
  type FileEntryOperationResult,
  type FilePreviewResult,
  type FileRenameEntryRequest,
  type FileSaveRequest,
  type FileSaveResult,
  type FileTrashEntryRequest,
} from '../../../../../shared/files';
import { readSavedWebWorkspaces } from '../authGate';
import type { WebHostAuthSession } from '../types';

function resolveWebVpsTarget(session: WebHostAuthSession, workspaceId: string): { endpoint: string; token: string } {
  const saved = readSavedWebWorkspaces().find((entry) => entry.workspaceId === workspaceId);
  if (saved?.endpoint && saved?.token) {
    return { endpoint: saved.endpoint.replace(/\/+$/, ''), token: saved.token };
  }
  return { endpoint: session.endpoint.replace(/\/+$/, ''), token: session.token };
}

export function createWebVpsFsHandlers(
  session: WebHostAuthSession,
  emitFileChanged: (filePath: string, content: string) => void,
) {
  return {
    listDir: async (
      dirPath: string,
      maxDepth = 3,
      includeHidden = false,
    ): Promise<{ ok: boolean; entries?: DirEntry[]; error?: string }> => {
      const parsed = parseVpsFsPath(dirPath);
      if (!parsed) return { ok: false, error: 'Not available in Web mode (listDir)' };
      const target = resolveWebVpsTarget(session, parsed.workspaceId);
      const qs = new URLSearchParams({
        path: parsed.remotePath,
        maxDepth: String(maxDepth),
        ...(includeHidden ? { includeHidden: '1' } : {}),
      });
      try {
        const res = await fetch(`${target.endpoint}/v1/fs/entries?${qs.toString()}`, {
          headers: { Authorization: `Bearer ${target.token}` },
        });
        const body = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          entries?: DirEntry[];
          error?: string;
          message?: string;
        };
        if (!res.ok || !body.ok || !Array.isArray(body.entries)) {
          return { ok: false, error: body.error || body.message || `HTTP ${res.status}` };
        }
        return { ok: true, entries: body.entries };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    preview: async (filePath: string): Promise<FilePreviewResult> => {
      const parsed = parseVpsFsPath(filePath);
      if (!parsed) return { ok: false, error: 'Not available in Web mode (preview)' };
      const target = resolveWebVpsTarget(session, parsed.workspaceId);
      const qs = new URLSearchParams({ path: parsed.remotePath });
      try {
        const res = await fetch(`${target.endpoint}/v1/fs/preview?${qs.toString()}`, {
          headers: { Authorization: `Bearer ${target.token}` },
        });
        const body = (await res.json().catch(() => null)) as FilePreviewResult | { message?: string } | null;
        if (!body || !('ok' in body)) {
          return { ok: false, error: (body && 'message' in body && body.message) || `HTTP ${res.status}` };
        }
        return body;
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    savePreview: async (request: FileSaveRequest): Promise<FileSaveResult> => {
      if (session.role === 'viewer') {
        return { ok: false, error: 'Read-only viewer role cannot modify files.' };
      }
      const parsed = parseVpsFsPath(request.filePath);
      if (!parsed) return { ok: false, error: 'Not available in Web mode (savePreview)' };
      const target = resolveWebVpsTarget(session, parsed.workspaceId);
      try {
        const res = await fetch(`${target.endpoint}/v1/fs/save`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${target.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            filePath: parsed.remotePath,
            content: request.content,
            expectedVersion: request.expectedVersion,
          }),
        });
        const body = (await res.json().catch(() => null)) as FileSaveResult | { message?: string } | null;
        if (!body || !('ok' in body)) {
          return { ok: false, error: (body && 'message' in body && body.message) || `HTTP ${res.status}` };
        }
        if (body.ok) emitFileChanged(request.filePath, request.content);
        return body;
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    createEntry: async (request: FileCreateEntryRequest): Promise<FileEntryOperationResult> => {
      if (session.role === 'viewer') return { ok: false, error: 'Read-only viewer role cannot modify files.' };
      const root = parseVpsFsPath(request.rootPath);
      const parent = parseVpsFsPath(request.parentPath);
      if (!root || !parent || root.workspaceId !== parent.workspaceId) {
        return { ok: false, error: 'Not available in Web mode (createEntry)' };
      }
      const target = resolveWebVpsTarget(session, root.workspaceId);
      try {
        const res = await fetch(`${target.endpoint}/v1/fs/create`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${target.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            rootPath: root.remotePath,
            parentPath: parent.remotePath,
            name: request.name,
            kind: request.kind,
          }),
        });
        const body = (await res.json().catch(() => ({}))) as { ok?: boolean; path?: string; error?: string; message?: string };
        if (!res.ok || !body.ok || !body.path) {
          return { ok: false, error: body.error || body.message || `HTTP ${res.status}` };
        }
        return { ok: true, path: formatVpsFsPath(root.workspaceId, body.path) };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    renameEntry: async (request: FileRenameEntryRequest): Promise<FileEntryOperationResult> => {
      if (session.role === 'viewer') return { ok: false, error: 'Read-only viewer role cannot modify files.' };
      const root = parseVpsFsPath(request.rootPath);
      const entry = parseVpsFsPath(request.entryPath);
      if (!root || !entry || root.workspaceId !== entry.workspaceId) {
        return { ok: false, error: 'Not available in Web mode (renameEntry)' };
      }
      const target = resolveWebVpsTarget(session, root.workspaceId);
      try {
        const res = await fetch(`${target.endpoint}/v1/fs/rename`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${target.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            rootPath: root.remotePath,
            entryPath: entry.remotePath,
            newName: request.newName,
          }),
        });
        const body = (await res.json().catch(() => ({}))) as { ok?: boolean; path?: string; error?: string; message?: string };
        if (!res.ok || !body.ok || !body.path) {
          return { ok: false, error: body.error || body.message || `HTTP ${res.status}` };
        }
        return { ok: true, path: formatVpsFsPath(root.workspaceId, body.path) };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    trashEntry: async (request: FileTrashEntryRequest): Promise<FileEntryOperationResult> => {
      if (session.role === 'viewer') return { ok: false, error: 'Read-only viewer role cannot modify files.' };
      const root = parseVpsFsPath(request.rootPath);
      const entry = parseVpsFsPath(request.entryPath);
      if (!root || !entry || root.workspaceId !== entry.workspaceId) {
        return { ok: false, error: 'Not available in Web mode (trashEntry)' };
      }
      const target = resolveWebVpsTarget(session, root.workspaceId);
      try {
        const res = await fetch(`${target.endpoint}/v1/fs/trash`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${target.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            rootPath: root.remotePath,
            entryPath: entry.remotePath,
          }),
        });
        const body = (await res.json().catch(() => ({}))) as { ok?: boolean; path?: string; error?: string; message?: string };
        if (!res.ok || !body.ok || !body.path) {
          return { ok: false, error: body.error || body.message || `HTTP ${res.status}` };
        }
        return { ok: true, path: formatVpsFsPath(root.workspaceId, body.path) };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}
