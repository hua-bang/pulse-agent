export type FilePreviewResult =
  | { ok: true; kind: 'text'; content: string; version: string }
  | { ok: true; kind: 'unsupported' | 'too-large' }
  | { ok: false; error: string };

export interface DirEntry {
  name: string;
  type: 'file' | 'dir';
  children?: DirEntry[];
}

export interface FileWriteRequest { filePath: string; content: string; expectedVersion?: string }
export interface FileSaveRequest extends FileWriteRequest { expectedVersion: string }
export type FileSaveResult = { ok: true; version: string } | { ok: false; error: string; conflict?: boolean };
export interface FileReadResult { ok: boolean; content?: string; version?: string; error?: string }
export interface FileWriteResult { ok: boolean; version?: string; error?: string; conflict?: boolean }

export interface FileCreateEntryRequest {
  rootPath: string;
  parentPath: string;
  name: string;
  kind: 'file' | 'directory';
}

export interface FileRenameEntryRequest {
  rootPath: string;
  entryPath: string;
  newName: string;
}

export interface FileTrashEntryRequest {
  rootPath: string;
  entryPath: string;
}

export type FileEntryOperationResult =
  | { ok: true; path: string }
  | { ok: false; error: string };

export const VPS_FS_PREFIX = 'vps-fs://';

export interface ParsedVpsFsPath {
  workspaceId: string;
  remotePath: string;
}

export function formatVpsFsPath(workspaceId: string, remotePath: string): string {
  const cleanWs = encodeURIComponent(workspaceId.trim());
  const normalized = remotePath.trim().replace(/\\/g, '/');
  const abs = normalized.startsWith('/') ? normalized : `/${normalized}`;
  const collapsed = abs.replace(/^\/+/, '/');
  const trimmed = collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed;
  return `${VPS_FS_PREFIX}${cleanWs}${trimmed}`;
}

export function parseVpsFsPath(raw: string): ParsedVpsFsPath | null {
  if (typeof raw !== 'string' || !raw.startsWith(VPS_FS_PREFIX)) return null;
  const rest = raw.slice(VPS_FS_PREFIX.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return null;
  const rawWs = rest.slice(0, slash);
  const rawRemote = rest.slice(slash) || '/';
  const remotePath = rawRemote.replace(/^\/+/, '/');
  try {
    const workspaceId = decodeURIComponent(rawWs);
    if (!workspaceId) return null;
    return { workspaceId, remotePath };
  } catch {
    return null;
  }
}
