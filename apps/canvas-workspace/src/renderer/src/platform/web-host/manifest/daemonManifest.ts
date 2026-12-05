import type { WebHostAuthSession } from '../types';

export interface WebWorkspaceFolder {
  id: string;
  name: string;
  icon?: unknown;
  collapsed?: boolean;
  parentId?: string;
}

export interface DaemonWorkspaceEntry {
  id: string;
  name?: string;
  folderId?: string;
  icon?: unknown;
  rootFolder?: string;
}

export interface DaemonWorkspaceListing {
  entries: DaemonWorkspaceEntry[];
  folders?: WebWorkspaceFolder[];
}

type DaemonCanvasStorage = Pick<import('@pulse-coder/storage').PulseStorage, 'canvas'>;

export function parseFolders(raw: unknown): WebWorkspaceFolder[] {
  if (!Array.isArray(raw)) return [];
  const out: WebWorkspaceFolder[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as { id?: unknown; name?: unknown; icon?: unknown; collapsed?: unknown; parentId?: unknown };
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    if (!id || !name) continue;
    out.push({
      id,
      name,
      ...(rec.icon !== undefined ? { icon: rec.icon } : {}),
      ...(typeof rec.collapsed === 'boolean' ? { collapsed: rec.collapsed } : {}),
      ...(typeof rec.parentId === 'string' && rec.parentId.trim() ? { parentId: rec.parentId.trim() } : {}),
    });
  }
  return out;
}

/**
 * Discover all workspaces on the VPS along with stored human-readable names,
 * icons, rootFolder, and folder hierarchy from `__workspaces__` manifest metadata,
 * per-canvas metadata, and `/v1/shares` labels.
 */
export async function listDaemonWorkspaces(
  getStorage: () => Promise<DaemonCanvasStorage>,
  session: Pick<WebHostAuthSession, 'endpoint' | 'token' | 'role' | 'workspaceId'>,
): Promise<DaemonWorkspaceListing> {
  const storage = await getStorage();
  const metaById = new Map<string, { name?: string; folderId?: string; icon?: unknown; rootFolder?: string }>();
  let folders: WebWorkspaceFolder[] = [];
  const ids: string[] = [];

  try {
    const manifestSnap = await storage.canvas.read('__workspaces__');
    const rawList = manifestSnap?.metadata?.workspaces;
    if (Array.isArray(rawList)) {
      for (const entry of rawList) {
        if (!entry || typeof entry !== 'object') continue;
        const rec = entry as { id?: unknown; name?: unknown; folderId?: unknown; icon?: unknown; rootFolder?: unknown };
        const id = typeof rec.id === 'string' ? rec.id.trim() : '';
        if (!id) continue;
        const name = typeof rec.name === 'string' ? rec.name.trim() : '';
        const folderId = typeof rec.folderId === 'string' && rec.folderId.trim() ? rec.folderId.trim() : undefined;
        const rootFolder = typeof rec.rootFolder === 'string' && rec.rootFolder.trim() ? rec.rootFolder.trim() : undefined;
        metaById.set(id, {
          ...(name && name !== id ? { name } : {}),
          ...(folderId ? { folderId } : {}),
          ...(rec.icon !== undefined ? { icon: rec.icon } : {}),
          ...(rootFolder ? { rootFolder } : {}),
        });
      }
    }
    folders = parseFolders(manifestSnap?.metadata?.folders);
  } catch {
    // Manifest is optional on older daemons.
  }

  let cursor: string | undefined;
  do {
    const page = await storage.canvas.list({ cursor, limit: 200 });
    for (const item of page.items) {
      if (item.workspaceId.startsWith('__')) continue;
      if (!ids.includes(item.workspaceId)) ids.push(item.workspaceId);
      const metaName =
        (typeof item.metadata?.name === 'string' && item.metadata.name.trim()) ||
        (typeof item.metadata?.title === 'string' && item.metadata.title.trim()) ||
        '';
      const existingMeta = metaById.get(item.workspaceId);
      if (metaName && metaName !== item.workspaceId && !existingMeta?.name) {
        metaById.set(item.workspaceId, { ...existingMeta, name: metaName });
      }
    }
    cursor = page.nextCursor;
  } while (cursor);

  const normalizedEndpoint = session.endpoint.trim().replace(/\/+$/, '');
  if (session.role === 'admin' && !session.workspaceId && ids.some((id) => !metaById.get(id)?.name)) {
    try {
      const res = await fetch(`${normalizedEndpoint}/v1/shares`, {
        headers: { Authorization: `Bearer ${session.token}` },
        signal: AbortSignal.timeout(4_000),
      });
      if (res.ok) {
        const data = (await res.json()) as { shares?: Array<{ workspaceId?: string; label?: string }> };
        for (const share of data.shares ?? []) {
          const id = share.workspaceId?.trim() ?? '';
          const label = share.label?.trim() ?? '';
          const existingMeta = metaById.get(id);
          if (id && label && label !== id && !existingMeta?.name) {
            metaById.set(id, { ...existingMeta, name: label });
          }
        }
      }
    } catch {
      // Non-fatal fallback.
    }
  }

  return {
    entries: ids.map((id) => {
      const m = metaById.get(id);
      return {
        id,
        ...(m?.name ? { name: m.name } : {}),
        ...(m?.folderId ? { folderId: m.folderId } : {}),
        ...(m?.icon !== undefined ? { icon: m.icon } : {}),
        ...(m?.rootFolder ? { rootFolder: m.rootFolder } : {}),
      };
    }),
    ...(folders.length > 0 ? { folders } : {}),
  };
}

/** Persist admin-owned workspace names, icons, rootFolder, and folders to VPS `__workspaces__` so all browsers stay synced. */
export async function persistDaemonWorkspaceNames(
  getStorage: () => Promise<DaemonCanvasStorage>,
  entries: ReadonlyArray<{ id: string; name: string; folderId?: string; icon?: unknown; rootFolder?: string }>,
  folders?: readonly WebWorkspaceFolder[],
): Promise<void> {
  if (entries.length === 0 && !folders) return;
  try {
    const storage = await getStorage();
    if (!storage.canvas.commit) return;
    const existing = await storage.canvas.read('__workspaces__');
    const prevList = Array.isArray(existing?.metadata?.workspaces)
      ? (existing.metadata.workspaces as Array<Record<string, unknown>>)
      : [];
    const byId = new Map<string, Record<string, unknown>>();
    for (const item of prevList) {
      if (item && typeof item === 'object' && typeof item.id === 'string' && item.id.trim()) {
        byId.set(item.id.trim(), { ...item });
      }
    }
    let changed = false;
    for (const entry of entries) {
      if (!entry.id) continue;
      const prev = byId.get(entry.id);
      const next: Record<string, unknown> = {
        ...(prev ?? {}),
        id: entry.id,
        ...(entry.name && entry.name !== entry.id ? { name: entry.name } : prev?.name ? { name: prev.name } : {}),
      };
      if (entry.folderId) next.folderId = entry.folderId;
      else delete next.folderId;
      if (entry.icon !== undefined) next.icon = entry.icon;
      else delete next.icon;
      if (entry.rootFolder) next.rootFolder = entry.rootFolder;
      else if (prev?.rootFolder) next.rootFolder = prev.rootFolder;
      if (JSON.stringify(prev ?? null) !== JSON.stringify(next)) {
        byId.set(entry.id, next);
        changed = true;
      }
    }
    const prevFolders = existing?.metadata?.folders;
    if (folders !== undefined && JSON.stringify(prevFolders ?? []) !== JSON.stringify(folders)) {
      changed = true;
    }
    if (!changed) return;
    await storage.canvas.commit({
      workspaceId: '__workspaces__',
      expectedRevision: existing?.revision ?? null,
      ...(existing?.generation ? { expectedGeneration: existing.generation } : {}),
      metadata: {
        ...(existing?.metadata ?? {}),
        version: 2,
        workspaces: [...byId.values()],
        ...(folders !== undefined ? { folders: [...folders] } : {}),
        updatedAt: Date.now(),
      } as unknown as Parameters<DaemonCanvasStorage['canvas']['commit']>[0]['metadata'],
    });
  } catch {
    // Non-fatal: localStorage still retains the names locally.
  }
}
