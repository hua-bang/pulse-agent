import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { CanvasSnapshot, JsonObject } from '@pulse-coder/storage';

const WORKSPACES_MANIFEST_FILENAME = '__workspaces__.json';

export interface DiskWorkspaceEntry {
  id: string;
  name?: string;
  icon?: unknown;
  folderId?: string;
  rootFolder?: string;
}

export interface DiskWorkspaceFolder {
  id: string;
  name: string;
  icon?: unknown;
  collapsed?: boolean;
  parentId?: string;
}

export interface DiskWorkspaceManifest {
  workspaces: DiskWorkspaceEntry[];
  folders: DiskWorkspaceFolder[];
  hasFolders: boolean;
  activeId?: string;
  mtimeMs: number;
}

function optionalText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function parseWorkspaceEntries(raw: unknown): DiskWorkspaceEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: DiskWorkspaceEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = optionalText(rec.id);
    if (!id) continue;
    const name = optionalText(rec.name);
    const folderId = optionalText(rec.folderId);
    const rootFolder = optionalText(rec.rootFolder);
    out.push({
      id,
      ...(name && name !== id ? { name } : {}),
      ...(rec.icon !== undefined ? { icon: rec.icon } : {}),
      ...(folderId ? { folderId } : {}),
      ...(rootFolder ? { rootFolder } : {}),
    });
  }
  return out;
}

function parseFolders(raw: unknown): DiskWorkspaceFolder[] {
  if (!Array.isArray(raw)) return [];
  const out: DiskWorkspaceFolder[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = optionalText(rec.id);
    const name = optionalText(rec.name);
    if (!id || !name) continue;
    const parentId = optionalText(rec.parentId);
    out.push({
      id,
      name,
      ...(rec.icon !== undefined ? { icon: rec.icon } : {}),
      ...(typeof rec.collapsed === 'boolean' ? { collapsed: rec.collapsed } : {}),
      ...(parentId ? { parentId } : {}),
    });
  }
  return out;
}

/**
 * Read Desktop's `__workspaces__.json` when the daemon serves a local desktop
 * canvas data directory. Returns null when absent (e.g. standalone Linux VPS).
 */
export async function readDiskWorkspaceManifest(
  dataDir: string,
): Promise<DiskWorkspaceManifest | null> {
  const manifestPath = join(dataDir, WORKSPACES_MANIFEST_FILENAME);
  try {
    const [info, raw] = await Promise.all([stat(manifestPath), readFile(manifestPath, 'utf8')]);
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return null;
    const rawList = Array.isArray(parsed.workspaces)
      ? parsed.workspaces
      : Array.isArray(parsed.entries)
        ? parsed.entries
        : [];
    const workspaces = parseWorkspaceEntries(rawList);
    const hasFolders = Array.isArray(parsed.folders);
    const folders = parseFolders(parsed.folders);
    const activeId = optionalText(parsed.activeId);
    if (workspaces.length === 0 && folders.length === 0) return null;
    return {
      workspaces,
      folders,
      hasFolders,
      ...(activeId ? { activeId } : {}),
      mtimeMs: Math.round(info.mtimeMs),
    };
  } catch {
    return null;
  }
}

/**
 * Overlay Desktop's `__workspaces__.json` onto SQLite's `__workspaces__`
 * snapshot so remote/mobile clients see real workspace names, icons, folders,
 * and `rootFolder` when connecting to a local desktop host.
 */
export function mergeWorkspaceManifestSnapshot(
  sqliteSnap: CanvasSnapshot | null,
  disk: DiskWorkspaceManifest | null,
): CanvasSnapshot | null {
  if (!disk) return sqliteSnap;

  const sqliteMeta = (sqliteSnap?.metadata ?? {}) as Record<string, unknown>;
  const sqliteUpdatedAt = typeof sqliteMeta.updatedAt === 'number' ? sqliteMeta.updatedAt : 0;
  const sqliteIsNewer = Boolean(sqliteSnap) && sqliteUpdatedAt > disk.mtimeMs;

  const mergedWorkspaces = new Map<string, Record<string, unknown>>();
  for (const entry of disk.workspaces) {
    mergedWorkspaces.set(entry.id, { ...entry });
  }

  const sqliteWorkspaces = Array.isArray(sqliteMeta.workspaces)
    ? (sqliteMeta.workspaces as Array<Record<string, unknown>>)
    : [];
  for (const rawItem of sqliteWorkspaces) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const id = optionalText(rawItem.id);
    if (!id) continue;
    const diskEntry = mergedWorkspaces.get(id);
    if (!diskEntry || sqliteIsNewer) {
      // Newer SQLite entry is authoritative so explicit removals of folderId/icon/rootFolder stick.
      mergedWorkspaces.set(id, { ...rawItem, id });
    }
  }

  const hasSqliteFolders = Array.isArray(sqliteMeta.folders);
  const sqliteFolders = hasSqliteFolders
    ? (sqliteMeta.folders as Array<Record<string, unknown>>)
    : [];
  const mergedFolders = new Map<string, Record<string, unknown>>();
  const hasAuthoritativeFolders =
    (sqliteIsNewer && hasSqliteFolders) || (!sqliteIsNewer && disk.hasFolders);
  if (sqliteIsNewer && hasSqliteFolders) {
    for (const rawFolder of sqliteFolders) {
      if (!rawFolder || typeof rawFolder !== 'object') continue;
      const id = optionalText(rawFolder.id);
      if (!id) continue;
      mergedFolders.set(id, { ...rawFolder, id });
    }
  } else if (disk.hasFolders) {
    for (const folder of disk.folders) {
      mergedFolders.set(folder.id, { ...folder });
    }
  } else {
    for (const rawFolder of sqliteFolders) {
      if (!rawFolder || typeof rawFolder !== 'object') continue;
      const id = optionalText(rawFolder.id);
      if (!id) continue;
      mergedFolders.set(id, { ...rawFolder, id });
    }
  }

  const activeId = sqliteIsNewer
    ? optionalText(sqliteMeta.activeId) ?? disk.activeId
    : disk.activeId ?? optionalText(sqliteMeta.activeId);

  const nextMetadata: JsonObject = {
    ...sqliteMeta,
    version: typeof sqliteMeta.version === 'number' ? sqliteMeta.version : 2,
    workspaces: [...mergedWorkspaces.values()] as JsonObject['workspaces'],
    ...(mergedFolders.size > 0
      ? { folders: [...mergedFolders.values()] as JsonObject['folders'] }
      : hasAuthoritativeFolders
        ? { folders: [] }
        : {}),
    ...(activeId ? { activeId } : {}),
    updatedAt: Math.max(sqliteUpdatedAt, disk.mtimeMs),
  };

  if (sqliteSnap) {
    return {
      ...sqliteSnap,
      metadata: nextMetadata,
    };
  }

  return {
    generation: '',
    workspaceId: '__workspaces__',
    revision: 0,
    metadata: nextMetadata,
    nodes: [],
    placements: [],
    edges: [],
  };
}
