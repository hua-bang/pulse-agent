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
} from '../../shared/files';

async function resolveTarget(workspaceId: string) {
  const { resolveRemoteWorkspaceTarget } = await import('../remote/client');
  return resolveRemoteWorkspaceTarget(workspaceId, 'any');
}

const formatError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export async function listVpsDir(
  dirPath: string,
  maxDepth = 3,
  includeHidden = false,
): Promise<{ ok: boolean; entries?: DirEntry[]; error?: string }> {
  const parsed = parseVpsFsPath(dirPath);
  if (!parsed) return { ok: false, error: 'Invalid remote folder path' };
  try {
    const target = await resolveTarget(parsed.workspaceId);
    if (!target) return { ok: false, error: 'Workspace is not connected to a remote VPS' };
    const qs = new URLSearchParams({
      path: parsed.remotePath,
      maxDepth: String(maxDepth),
      ...(includeHidden ? { includeHidden: '1' } : {}),
    });
    const res = await fetch(`${target.endpoint}/v1/fs/entries?${qs.toString()}`, {
      headers: { Authorization: `Bearer ${target.token}` },
      signal: AbortSignal.timeout(15_000),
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
  } catch (error) {
    return { ok: false, error: formatError(error) };
  }
}

export async function previewVpsFile(filePath: string): Promise<FilePreviewResult> {
  const parsed = parseVpsFsPath(filePath);
  if (!parsed) return { ok: false, error: 'Invalid remote file path' };
  try {
    const target = await resolveTarget(parsed.workspaceId);
    if (!target) return { ok: false, error: 'Workspace is not connected to a remote VPS' };
    const qs = new URLSearchParams({ path: parsed.remotePath });
    const res = await fetch(`${target.endpoint}/v1/fs/preview?${qs.toString()}`, {
      headers: { Authorization: `Bearer ${target.token}` },
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => null)) as FilePreviewResult | { message?: string } | null;
    if (!body || !('ok' in body)) {
      return { ok: false, error: (body && 'message' in body && body.message) || `HTTP ${res.status}` };
    }
    return body;
  } catch (error) {
    return { ok: false, error: formatError(error) };
  }
}

export async function saveVpsFilePreview(request: FileSaveRequest): Promise<FileSaveResult> {
  const parsed = parseVpsFsPath(request.filePath);
  if (!parsed) return { ok: false, error: 'Invalid remote file path' };
  try {
    const target = await resolveTarget(parsed.workspaceId);
    if (!target) return { ok: false, error: 'Workspace is not connected to a remote VPS' };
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
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => null)) as FileSaveResult | { message?: string } | null;
    if (!body || !('ok' in body)) {
      return { ok: false, error: (body && 'message' in body && body.message) || `HTTP ${res.status}` };
    }
    return body;
  } catch (error) {
    return { ok: false, error: formatError(error) };
  }
}

export async function createVpsEntry(request: FileCreateEntryRequest): Promise<FileEntryOperationResult> {
  const root = parseVpsFsPath(request.rootPath);
  const parent = parseVpsFsPath(request.parentPath);
  if (!root || !parent || root.workspaceId !== parent.workspaceId) {
    return { ok: false, error: 'Invalid remote folder path' };
  }
  try {
    const target = await resolveTarget(root.workspaceId);
    if (!target) return { ok: false, error: 'Workspace is not connected to a remote VPS' };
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
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean; path?: string; error?: string; message?: string };
    if (!res.ok || !body.ok || !body.path) {
      return { ok: false, error: body.error || body.message || `HTTP ${res.status}` };
    }
    return { ok: true, path: formatVpsFsPath(root.workspaceId, body.path) };
  } catch (error) {
    return { ok: false, error: formatError(error) };
  }
}

export async function renameVpsEntry(request: FileRenameEntryRequest): Promise<FileEntryOperationResult> {
  const root = parseVpsFsPath(request.rootPath);
  const entry = parseVpsFsPath(request.entryPath);
  if (!root || !entry || root.workspaceId !== entry.workspaceId) {
    return { ok: false, error: 'Invalid remote folder path' };
  }
  try {
    const target = await resolveTarget(root.workspaceId);
    if (!target) return { ok: false, error: 'Workspace is not connected to a remote VPS' };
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
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean; path?: string; error?: string; message?: string };
    if (!res.ok || !body.ok || !body.path) {
      return { ok: false, error: body.error || body.message || `HTTP ${res.status}` };
    }
    return { ok: true, path: formatVpsFsPath(root.workspaceId, body.path) };
  } catch (error) {
    return { ok: false, error: formatError(error) };
  }
}

export async function trashVpsEntry(request: FileTrashEntryRequest): Promise<FileEntryOperationResult> {
  const root = parseVpsFsPath(request.rootPath);
  const entry = parseVpsFsPath(request.entryPath);
  if (!root || !entry || root.workspaceId !== entry.workspaceId) {
    return { ok: false, error: 'Invalid remote folder path' };
  }
  try {
    const target = await resolveTarget(root.workspaceId);
    if (!target) return { ok: false, error: 'Workspace is not connected to a remote VPS' };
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
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean; path?: string; error?: string; message?: string };
    if (!res.ok || !body.ok || !body.path) {
      return { ok: false, error: body.error || body.message || `HTTP ${res.status}` };
    }
    return { ok: true, path: formatVpsFsPath(root.workspaceId, body.path) };
  } catch (error) {
    return { ok: false, error: formatError(error) };
  }
}
