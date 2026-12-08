import { readdir } from 'node:fs/promises';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import type { JsonObject, PulseStorage, WorkspaceBundle } from '@pulse-coder/storage';
import { listConfiguredRemoteWorkspaceIds } from '../config';

const MANIFEST_FILENAME = '__workspaces__.json';

const SKIPPED_TRANSFER_ENTRIES = new Set([
  '.DS_Store',
  '.workspace-import.json',
  'canvas.json',
  'canvas.json.bak',
  '__locks__',
  '__storage-backup__',
]);

export interface LocalManifestShape {
  activeId?: string;
  workspaces?: Array<Record<string, unknown>>;
  folders?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export function readLocalManifest(storeDir: string): LocalManifestShape {
  try {
    const parsed = JSON.parse(readFileSync(join(storeDir, MANIFEST_FILENAME), 'utf8')) as LocalManifestShape;
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {
    // Missing or unreadable manifest.
  }
  return { workspaces: [] };
}

export function writeLocalManifestAtomic(storeDir: string, manifest: LocalManifestShape): void {
  const path = join(storeDir, MANIFEST_FILENAME);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
}

export function isSafeRelativePath(relativePath: string): boolean {
  if (!relativePath || relativePath.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(relativePath)) {
    return false;
  }
  const normalized = relativePath.replace(/\\/g, '/');
  return !normalized.split('/').some((part) => part === '..' || part === '' || part === '.');
}

function stripTrailingSlash(dirPath: string): string {
  return dirPath.replace(/[\\/]+$/, '');
}

function joinWithTargetSep(targetDir: string, relParts: string[]): string {
  const cleanDir = stripTrailingSlash(targetDir);
  const targetSep = cleanDir.includes('\\') && !cleanDir.includes('/') ? '\\' : '/';
  return [cleanDir, ...relParts].join(targetSep);
}

/**
 * Rewrite `filePath` fields that point inside `fromDir` so they resolve inside
 * `toDir` on the destination machine. External paths outside `fromDir` stay intact.
 */
export function rewriteFilePathsInValue<T>(value: T, fromDir: string, toDir: string): T {
  const normalizedFrom = stripTrailingSlash(fromDir).replace(/\\/g, '/');
  if (!normalizedFrom || !toDir.trim()) return value;
  const prefix = `${normalizedFrom}/`;

  const visit = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(visit);
    if (!node || typeof node !== 'object') return node;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(node as Record<string, unknown>)) {
      if (key === 'filePath' && typeof item === 'string') {
        const normalizedItem = item.replace(/\\/g, '/');
        if (normalizedItem.startsWith(prefix)) {
          const rel = normalizedItem.slice(prefix.length);
          if (isSafeRelativePath(rel)) {
            out[key] = joinWithTargetSep(toDir, rel.split('/'));
            continue;
          }
        }
        out[key] = item;
        continue;
      }
      out[key] = visit(item);
    }
    return out;
  };

  return visit(value) as T;
}

/**
 * Rewrite project-relative `filePath` and `cwd` fields from `fromRoot` to
 * `toRoot` (matching both exact root equality and nested child paths).
 */
export function rewriteProjectRootInValue<T>(value: T, fromRoot: string, toRoot: string): T {
  const normalizedFrom = stripTrailingSlash(fromRoot).replace(/\\/g, '/');
  const cleanTo = stripTrailingSlash(toRoot);
  if (!normalizedFrom || !cleanTo) return value;
  const prefix = `${normalizedFrom}/`;

  const visit = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(visit);
    if (!node || typeof node !== 'object') return node;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(node as Record<string, unknown>)) {
      if ((key === 'filePath' || key === 'cwd') && typeof item === 'string') {
        const normalizedItem = stripTrailingSlash(item).replace(/\\/g, '/');
        if (normalizedItem === normalizedFrom) {
          out[key] = cleanTo;
          continue;
        }
        if (normalizedItem.startsWith(prefix)) {
          const rel = normalizedItem.slice(prefix.length);
          if (isSafeRelativePath(rel)) {
            out[key] = joinWithTargetSep(cleanTo, rel.split('/'));
            continue;
          }
        }
        out[key] = item;
        continue;
      }
      out[key] = visit(item);
    }
    return out;
  };

  return visit(value) as T;
}

export function hasAnyFilePathValue(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasAnyFilePathValue);
  if (!value || typeof value !== 'object') return false;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'filePath' && typeof item === 'string' && item.trim()) return true;
    if (hasAnyFilePathValue(item)) return true;
  }
  return false;
}

export async function collectLocalTransferFiles(workspaceDir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (currentDir: string): Promise<void> => {
    const entries = await readdir(currentDir, { withFileTypes: true }).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of entries) {
      if (
        entry.name.startsWith('.') ||
        entry.name.endsWith('.tmp') ||
        SKIPPED_TRANSFER_ENTRIES.has(entry.name)
      ) {
        continue;
      }
      const fullPath = join(currentDir, entry.name);
      const relPosix = relative(workspaceDir, fullPath).split(sep).join('/');
      if (!isSafeRelativePath(relPosix)) continue;
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        if (/^nodes\/[^/]+\.json(?:\.bak)?$/.test(relPosix)) continue;
        out.push(relPosix);
      }
    }
  };
  await walk(workspaceDir);
  out.sort((a, b) => a.localeCompare(b));
  return out;
}

export interface RemoteFileListResult {
  supported: boolean;
  workspaceDir?: string;
  files: string[];
}

export async function fetchRemoteWorkspaceFileList(
  endpoint: string,
  token: string,
  workspaceId: string,
): Promise<RemoteFileListResult> {
  const url = `${endpoint}/v1/files?workspaceId=${encodeURIComponent(workspaceId)}&list=1`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status === 400 || res.status === 404) {
    return { supported: false, files: [] };
  }
  const body = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    workspaceDir?: string;
    files?: unknown;
    message?: string;
  };
  if (!res.ok || !body.ok) {
    throw new Error(body.message || `Failed to list remote workspace files (HTTP ${res.status})`);
  }
  const files = Array.isArray(body.files)
    ? body.files.filter((f): f is string => typeof f === 'string' && isSafeRelativePath(f))
    : [];
  return {
    supported: true,
    workspaceDir: typeof body.workspaceDir === 'string' ? body.workspaceDir : undefined,
    files,
  };
}

export async function pickUniqueRemoteWorkspaceId(
  remoteStorage: PulseStorage,
  preferredId: string,
): Promise<string> {
  const existing = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await remoteStorage.canvas.list({ cursor, limit: 200 });
    for (const item of page.items) {
      existing.add(item.workspaceId);
    }
    cursor = page.nextCursor;
  } while (cursor);

  const clean = preferredId.trim() || `ws-${Date.now()}`;
  if (!existing.has(clean)) return clean;
  let suffix = 2;
  while (existing.has(`${clean}-${suffix}`)) {
    suffix += 1;
  }
  return `${clean}-${suffix}`;
}

export function pickUniqueLocalWorkspaceId(
  remoteWorkspaceId: string,
  deviceId: string,
  storeDir: string,
): string {
  const manifest = readLocalManifest(storeDir);
  const existingIds = new Set<string>(listConfiguredRemoteWorkspaceIds(storeDir));
  for (const ws of manifest.workspaces ?? []) {
    if (typeof ws?.id === 'string' && ws.id.trim()) existingIds.add(ws.id.trim());
  }
  const isAvailable = (id: string) => !existingIds.has(id) && !existsSync(join(storeDir, id));
  const clean = remoteWorkspaceId.trim() || `ws-${Date.now()}`;
  if (isAvailable(clean)) return clean;
  const slug = deviceId.replace(/[^a-zA-Z0-9_-]/g, '-').replace(/-+/g, '-').slice(0, 18) || 'remote';
  let candidate = `${clean}-${slug}`;
  let idx = 2;
  while (!isAvailable(candidate)) {
    candidate = `${clean}-${slug}-${idx}`;
    idx += 1;
  }
  return candidate;
}

export async function registerRemoteWorkspaceInManifest(
  remoteStorage: PulseStorage,
  entry: { id: string; name: string; rootFolder?: string },
): Promise<void> {
  const current = await remoteStorage.canvas.read('__workspaces__').catch(() => null);
  const meta = (current?.metadata ?? {}) as Record<string, unknown>;
  const existingWorkspaces = Array.isArray(meta.workspaces)
    ? [...(meta.workspaces as Array<Record<string, unknown>>)]
    : [];
  const cleanRoot = entry.rootFolder?.trim();
  const nextEntry = {
    id: entry.id,
    name: entry.name,
    ...(cleanRoot ? { rootFolder: cleanRoot } : {}),
    createdAt: Date.now(),
  };
  const idx = existingWorkspaces.findIndex((item) => item && item.id === entry.id);
  if (idx >= 0) {
    existingWorkspaces[idx] = { ...existingWorkspaces[idx], ...nextEntry };
  } else {
    existingWorkspaces.push(nextEntry);
  }
  const nextMetadata: JsonObject = {
    ...meta,
    version: typeof meta.version === 'number' ? meta.version : 2,
    workspaces: existingWorkspaces as JsonObject['workspaces'],
    updatedAt: Date.now(),
  };
  await remoteStorage.canvas.commit({
    workspaceId: '__workspaces__',
    expectedRevision: current ? current.revision : null,
    ...(current?.generation ? { expectedGeneration: current.generation } : {}),
    metadata: nextMetadata,
  });
}

export function buildImportPayload(
  workspaceId: string,
  bundle: WorkspaceBundle,
  fromDir?: string,
  toDir?: string,
  fromProjectRoot?: string,
  toProjectRoot?: string,
) {
  let rewritten = fromDir && toDir ? rewriteFilePathsInValue(bundle, fromDir, toDir) : bundle;
  if (fromProjectRoot && toProjectRoot) {
    rewritten = rewriteProjectRootInValue(rewritten, fromProjectRoot, toProjectRoot);
  }
  return {
    canvas: {
      workspaceId,
      metadata: rewritten.canvas.metadata,
      nodes: rewritten.canvas.nodes,
      placements: rewritten.canvas.placements,
      edges: rewritten.canvas.edges,
    },
    currentSessionId: rewritten.conversationScope?.currentSessionId ?? null,
    conversations: rewritten.conversations.map((conv) => ({
      sessionId: conv.sessionId,
      metadata: conv.metadata,
      messages: conv.messages,
    })),
  };
}
