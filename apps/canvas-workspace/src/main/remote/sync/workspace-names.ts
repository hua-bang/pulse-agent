import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PulseStorage } from '@pulse-coder/storage';
import { getRemotePulseStorage, resolveRemoteWorkspaceTarget, type ResolvedRemoteTarget } from '../client';
import { getRemoteWorkspaceConfig, isRemoteStorageEnabled, type RemoteVpsWorkspaceConfig } from '../config';

const MANIFEST_ID = '__workspaces__';

interface ManifestWorkspaceEntry {
  id: string;
  name: string;
  folderId?: string;
  icon?: unknown;
  rootFolder?: string;
}

interface ManifestFolderEntry {
  id: string;
  name: string;
  icon?: unknown;
  collapsed?: boolean;
  parentId?: string;
}

export interface SyncRemoteWorkspaceNamesDeps {
  getConfig: (workspaceId: string) => RemoteVpsWorkspaceConfig | undefined;
  resolveTarget: (workspaceId: string) => Promise<ResolvedRemoteTarget | null>;
  getStorage: (workspaceId: string) => Promise<{ storage: Pick<PulseStorage, 'canvas'>; target: ResolvedRemoteTarget } | null>;
}

const lastSyncedSignatureByPool = new Map<string, string>();
let diskSyncScheduled = false;

export function resetRemoteWorkspaceNameSyncCache(): void {
  lastSyncedSignatureByPool.clear();
  diskSyncScheduled = false;
}

function parseManifest(manifestData: unknown): {
  workspaces: ManifestWorkspaceEntry[];
  folders: ManifestFolderEntry[];
} {
  if (!manifestData || typeof manifestData !== 'object') return { workspaces: [], folders: [] };
  const obj = manifestData as { workspaces?: unknown; folders?: unknown };
  const workspaces: ManifestWorkspaceEntry[] = [];
  if (Array.isArray(obj.workspaces)) {
    for (const item of obj.workspaces) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as { id?: unknown; name?: unknown; folderId?: unknown; icon?: unknown; rootFolder?: unknown };
      const id = typeof rec.id === 'string' ? rec.id.trim() : '';
      const name = typeof rec.name === 'string' ? rec.name.trim() : '';
      const folderId = typeof rec.folderId === 'string' && rec.folderId.trim() ? rec.folderId.trim() : undefined;
      const rawRoot = typeof rec.rootFolder === 'string' ? rec.rootFolder.trim() : '';
      const rootFolder = rawRoot && !rawRoot.startsWith('/Users/') ? rawRoot : undefined;
      if (!id || (!name && !folderId && !rec.icon && !rootFolder)) continue;
      workspaces.push({
        id,
        name: name && name !== id ? name : id,
        ...(folderId ? { folderId } : {}),
        ...(rec.icon !== undefined ? { icon: rec.icon } : {}),
        ...(rootFolder ? { rootFolder } : {}),
      });
    }
  }
  const folders: ManifestFolderEntry[] = [];
  if (Array.isArray(obj.folders)) {
    for (const item of obj.folders) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as { id?: unknown; name?: unknown; icon?: unknown; collapsed?: unknown; parentId?: unknown };
      const id = typeof rec.id === 'string' ? rec.id.trim() : '';
      const name = typeof rec.name === 'string' ? rec.name.trim() : '';
      if (!id || !name) continue;
      folders.push({
        id,
        name,
        ...(rec.icon !== undefined ? { icon: rec.icon } : {}),
        ...(typeof rec.collapsed === 'boolean' ? { collapsed: rec.collapsed } : {}),
        ...(typeof rec.parentId === 'string' && rec.parentId.trim() ? { parentId: rec.parentId.trim() } : {}),
      });
    }
  }
  return { workspaces, folders };
}

/**
 * Mirrors desktop workspace display names, icons, bound VPS directories, and
 * folder hierarchy into each connected VPS daemon's `__workspaces__` metadata.
 */
export async function syncRemoteWorkspaceNames(
  manifestData: unknown,
  deps?: Partial<SyncRemoteWorkspaceNamesDeps>,
): Promise<void> {
  const { workspaces, folders } = parseManifest(manifestData);
  if (workspaces.length === 0) return;

  const getConfig = deps?.getConfig ?? getRemoteWorkspaceConfig;
  const resolveTarget = deps?.resolveTarget ?? ((id) => resolveRemoteWorkspaceTarget(id, 'storage'));
  const getStorage = deps?.getStorage ?? getRemotePulseStorage;

  const foldersById = new Map(folders.map((f) => [f.id, f]));
  const byPool = new Map<string, { sampleLocalId: string; entries: Map<string, ManifestWorkspaceEntry> }>();
  for (const entry of workspaces) {
    const cfg = getConfig(entry.id);
    if (!cfg || !isRemoteStorageEnabled(cfg) || cfg.shareRole === 'viewer') continue;
    const remoteCwd = typeof cfg.cwd === 'string' && cfg.cwd.trim() && !cfg.cwd.trim().startsWith('/Users/')
      ? cfg.cwd.trim()
      : entry.rootFolder;
    if (entry.name === entry.id && !entry.folderId && entry.icon === undefined && !remoteCwd) continue;
    const target = await resolveTarget(entry.id).catch(() => null);
    if (!target || !target.endpoint || !target.token) continue;
    const poolKey = `${target.endpoint}::${target.token}`;
    let group = byPool.get(poolKey);
    if (!group) {
      group = { sampleLocalId: entry.id, entries: new Map() };
      byPool.set(poolKey, group);
    }
    group.entries.set(target.remoteWorkspaceId, {
      ...entry,
      id: target.remoteWorkspaceId,
      ...(remoteCwd ? { rootFolder: remoteCwd } : {}),
    });
  }

  for (const [poolKey, group] of byPool) {
    const sortedEntries = [...group.entries.values()].sort((a, b) => a.id.localeCompare(b.id));
    const neededFolderIds = new Set<string>();
    for (const entry of sortedEntries) {
      let fid = entry.folderId;
      while (fid && foldersById.has(fid) && !neededFolderIds.has(fid)) {
        neededFolderIds.add(fid);
        fid = foldersById.get(fid)?.parentId;
      }
    }
    const poolFolders = folders.filter((f) => neededFolderIds.has(f.id));
    const sig = JSON.stringify({ w: sortedEntries, f: poolFolders });
    if (lastSyncedSignatureByPool.get(poolKey) === sig) continue;

    try {
      const resolved = await getStorage(group.sampleLocalId);
      if (!resolved) continue;
      const existing = await resolved.storage.canvas.read(MANIFEST_ID);
      const prevMeta = (existing?.metadata ?? {}) as Record<string, unknown>;
      const prevList = Array.isArray(prevMeta.workspaces)
        ? (prevMeta.workspaces as Array<Record<string, unknown>>)
        : [];
      const mergedById = new Map<string, Record<string, unknown>>();
      for (const item of prevList) {
        if (item && typeof item === 'object' && typeof item.id === 'string' && item.id.trim()) {
          mergedById.set(item.id.trim(), { ...item });
        }
      }

      let changed = false;
      for (const entry of sortedEntries) {
        const current = mergedById.get(entry.id);
        const nextItem: Record<string, unknown> = {
          ...(current ?? {}),
          id: entry.id,
          ...(entry.name !== entry.id ? { name: entry.name } : current?.name ? { name: current.name } : {}),
        };
        if (entry.folderId) nextItem.folderId = entry.folderId;
        else delete nextItem.folderId;
        if (entry.icon !== undefined) nextItem.icon = entry.icon;
        else delete nextItem.icon;
        if (entry.rootFolder) nextItem.rootFolder = entry.rootFolder;
        else delete nextItem.rootFolder;

        if (JSON.stringify(current ?? null) !== JSON.stringify(nextItem)) {
          mergedById.set(entry.id, nextItem);
          changed = true;
        }
      }

      const prevFolders = Array.isArray(prevMeta.folders) ? (prevMeta.folders as Array<Record<string, unknown>>) : [];
      const mergedFoldersById = new Map<string, Record<string, unknown>>();
      for (const f of prevFolders) {
        if (f && typeof f === 'object' && typeof f.id === 'string' && f.id.trim()) {
          mergedFoldersById.set(f.id.trim(), { ...f });
        }
      }
      for (const f of poolFolders) {
        const nextFolder = { ...f } as Record<string, unknown>;
        if (JSON.stringify(mergedFoldersById.get(f.id) ?? null) !== JSON.stringify(nextFolder)) {
          mergedFoldersById.set(f.id, nextFolder);
          changed = true;
        }
      }

      if (changed) {
        await resolved.storage.canvas.commit({
          workspaceId: MANIFEST_ID,
          expectedRevision: existing?.revision ?? 0,
          metadata: {
            ...prevMeta,
            workspaces: [...mergedById.values()],
            ...(mergedFoldersById.size > 0 ? { folders: [...mergedFoldersById.values()] } : {}),
            updatedAt: Date.now(),
          } as Parameters<PulseStorage['canvas']['commit']>[0]['metadata'],
        });
      }
      lastSyncedSignatureByPool.set(poolKey, sig);
    } catch {
      // Best-effort sync: offline VPS or read-only token must never block local saves.
    }
  }
}

export async function syncRemoteWorkspaceNamesFromDisk(storeDir: string): Promise<void> {
  if (diskSyncScheduled) return;
  diskSyncScheduled = true;
  try {
    const raw = await readFile(join(storeDir, `${MANIFEST_ID}.json`), 'utf8');
    await syncRemoteWorkspaceNames(JSON.parse(raw));
  } catch {
    diskSyncScheduled = false;
  }
}
