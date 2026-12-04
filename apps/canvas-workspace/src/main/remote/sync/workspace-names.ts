import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PulseStorage } from '@pulse-coder/storage';
import { MANIFEST_ID, STORE_DIR } from '../../canvas/persistence/paths';
import { getRemotePulseStorage, resolveRemoteWorkspaceTarget, type ResolvedRemoteTarget } from '../client';
import { getRemoteWorkspaceConfig, isRemoteStorageEnabled, type RemoteVpsWorkspaceConfig } from '../config';

interface ManifestWorkspaceEntry {
  id: string;
  name: string;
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

function parseManifestWorkspaces(manifestData: unknown): ManifestWorkspaceEntry[] {
  if (!manifestData || typeof manifestData !== 'object') return [];
  const raw = (manifestData as { workspaces?: unknown }).workspaces;
  if (!Array.isArray(raw)) return [];
  const entries: ManifestWorkspaceEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as { id?: unknown; name?: unknown };
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    if (!id || !name || name === id) continue;
    entries.push({ id, name });
  }
  return entries;
}

/**
 * Mirrors desktop workspace display names into each connected VPS daemon's
 * `__workspaces__` manifest metadata so Web/H5 clients see real names instead of raw IDs.
 */
export async function syncRemoteWorkspaceNames(
  manifestData: unknown,
  deps?: Partial<SyncRemoteWorkspaceNamesDeps>,
): Promise<void> {
  const entries = parseManifestWorkspaces(manifestData);
  if (entries.length === 0) return;

  const getConfig = deps?.getConfig ?? getRemoteWorkspaceConfig;
  const resolveTarget = deps?.resolveTarget ?? ((id) => resolveRemoteWorkspaceTarget(id, 'storage'));
  const getStorage = deps?.getStorage ?? getRemotePulseStorage;

  const byPool = new Map<string, { sampleLocalId: string; names: Map<string, string> }>();
  for (const entry of entries) {
    const cfg = getConfig(entry.id);
    if (!cfg || !isRemoteStorageEnabled(cfg) || cfg.shareRole === 'viewer') continue;
    const target = await resolveTarget(entry.id).catch(() => null);
    if (!target || !target.endpoint || !target.token) continue;
    const poolKey = `${target.endpoint}::${target.token}`;
    let group = byPool.get(poolKey);
    if (!group) {
      group = { sampleLocalId: entry.id, names: new Map() };
      byPool.set(poolKey, group);
    }
    group.names.set(target.remoteWorkspaceId, entry.name);
  }

  for (const [poolKey, group] of byPool) {
    const sortedPairs = [...group.names.entries()].sort(([a], [b]) => a.localeCompare(b));
    const sig = JSON.stringify(sortedPairs);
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
      for (const [remoteId, displayName] of sortedPairs) {
        const current = mergedById.get(remoteId);
        if (!current) {
          mergedById.set(remoteId, { id: remoteId, name: displayName });
          changed = true;
        } else if (current.name !== displayName) {
          mergedById.set(remoteId, { ...current, name: displayName });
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

export async function syncRemoteWorkspaceNamesFromDisk(storeDir = STORE_DIR): Promise<void> {
  if (diskSyncScheduled) return;
  diskSyncScheduled = true;
  try {
    const raw = await readFile(join(storeDir, `${MANIFEST_ID}.json`), 'utf8');
    await syncRemoteWorkspaceNames(JSON.parse(raw));
  } catch {
    diskSyncScheduled = false;
  }
}
