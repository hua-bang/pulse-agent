import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { openRemoteStorage } from '@pulse-coder/storage/remote';
import type {
  OwnedDeviceWorkspaceItem,
  OwnedDeviceWorkspacesResult,
} from '../../../shared/api/remote-vps';
import { resolveRemoteTargetFromConfig } from '../client';
import {
  getRemoteWorkspaceConfig,
  listConfiguredRemoteWorkspaceIds,
  removeRemoteWorkspaceConfig,
  saveRemoteWorkspaceConfig,
  type RemoteVpsWorkspaceConfig,
} from '../config';
import { collectOwnedSshEntries, toDeviceWorkspaceConfigDto } from './index';

const DEFAULT_STORE_DIR = join(homedir(), '.pulse-coder', 'canvas');
const MANIFEST_FILENAME = '__workspaces__.json';

interface LocalManifestShape {
  activeId?: string;
  workspaces?: Array<Record<string, unknown>>;
  folders?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

function readLocalManifest(storeDir: string): LocalManifestShape {
  try {
    const parsed = JSON.parse(readFileSync(join(storeDir, MANIFEST_FILENAME), 'utf8')) as LocalManifestShape;
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {
    // Missing or unreadable manifest.
  }
  return { workspaces: [] };
}

function writeLocalManifestAtomic(storeDir: string, manifest: LocalManifestShape): void {
  const path = join(storeDir, MANIFEST_FILENAME);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
}

function normalizeEndpointKey(endpoint?: string): string {
  return endpoint ? endpoint.trim().replace(/\/+$/, '') : '';
}

function findMountedLocalWorkspaceId(
  device: { sshHost: string; endpoint?: string },
  remoteWorkspaceId: string,
  storeDir?: string,
): string | undefined {
  const targetEp = normalizeEndpointKey(device.endpoint);
  for (const localId of listConfiguredRemoteWorkspaceIds(storeDir)) {
    const cfg = getRemoteWorkspaceConfig(localId, storeDir);
    if (!cfg || cfg.shareRole) continue;
    const cfgRemoteId = cfg.remoteWorkspaceId?.trim() || localId;
    if (cfgRemoteId !== remoteWorkspaceId) continue;
    if (device.sshHost && cfg.sshHost?.trim() === device.sshHost) return localId;
    if (targetEp && normalizeEndpointKey(cfg.endpoint) === targetEp) return localId;
  }
  return undefined;
}

function makeUniqueLocalWorkspaceId(
  remoteWorkspaceId: string,
  deviceId: string,
  storeDir: string,
): string {
  const manifest = readLocalManifest(storeDir);
  const existingIds = new Set<string>(listConfiguredRemoteWorkspaceIds(storeDir));
  for (const ws of manifest.workspaces ?? []) {
    if (typeof ws?.id === 'string' && ws.id.trim()) existingIds.add(ws.id.trim());
  }
  if (!existingIds.has(remoteWorkspaceId)) return remoteWorkspaceId;
  const slug = deviceId.replace(/[^a-zA-Z0-9_-]/g, '-').replace(/-+/g, '-').slice(0, 18) || 'remote';
  let candidate = `${remoteWorkspaceId}-${slug}`;
  let idx = 2;
  while (existingIds.has(candidate)) {
    candidate = `${remoteWorkspaceId}-${slug}-${idx}`;
    idx += 1;
  }
  return candidate;
}

/**
 * List native workspaces hosted on an owned remote device (another Mac or VPS).
 * The remote daemon already enforces the single-hop rule so transitive shares
 * from third machines are excluded.
 */
export async function listOwnedDeviceWorkspaces(
  deviceId: string,
  options?: { devicesPath?: string; storeDir?: string },
): Promise<OwnedDeviceWorkspacesResult> {
  const key = deviceId.trim();
  if (!key) return { ok: false, error: 'Device identifier is required.' };
  const entry = collectOwnedSshEntries(options).find(
    (e) => e.id === key || (e.sshHost && e.sshHost === key),
  );
  if (!entry) return { ok: false, error: `设备 "${key}" 未连接。` };

  try {
    const target = await resolveRemoteTargetFromConfig(
      `__list_${entry.id}`,
      toDeviceWorkspaceConfigDto(entry),
    );
    const storage = await openRemoteStorage({
      endpoint: target.endpoint,
      token: target.token,
      timeoutMs: 8_000,
    });
    const metaById = new Map<string, { name?: string; folderId?: string; rootFolder?: string }>();
    try {
      const manifest = await storage.canvas.read('__workspaces__');
      const rawList = manifest?.metadata?.workspaces;
      if (Array.isArray(rawList)) {
        for (const item of rawList) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as { id?: unknown; name?: unknown; folderId?: unknown; rootFolder?: unknown };
          const id = typeof rec.id === 'string' ? rec.id.trim() : '';
          if (!id) continue;
          metaById.set(id, {
            ...(typeof rec.name === 'string' && rec.name.trim() ? { name: rec.name.trim() } : {}),
            ...(typeof rec.folderId === 'string' && rec.folderId.trim()
              ? { folderId: rec.folderId.trim() }
              : {}),
            ...(typeof rec.rootFolder === 'string' && rec.rootFolder.trim()
              ? { rootFolder: rec.rootFolder.trim() }
              : {}),
          });
        }
      }
    } catch {
      // Older daemons without __workspaces__ metadata still return canvas.list IDs.
    }

    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await storage.canvas.list({ cursor, limit: 200 });
      for (const item of page.items) {
        if (item.workspaceId.startsWith('__')) continue;
        if (!ids.includes(item.workspaceId)) ids.push(item.workspaceId);
      }
      cursor = page.nextCursor;
    } while (cursor);

    const workspaces: OwnedDeviceWorkspaceItem[] = ids.map((id) => {
      const m = metaById.get(id);
      const mountedLocalId = findMountedLocalWorkspaceId(entry, id, options?.storeDir);
      return {
        id,
        name: m?.name && m.name !== id ? m.name : id,
        ...(m?.folderId ? { folderId: m.folderId } : {}),
        ...(m?.rootFolder ? { rootFolder: m.rootFolder } : {}),
        mounted: Boolean(mountedLocalId),
        ...(mountedLocalId ? { localWorkspaceId: mountedLocalId } : {}),
      };
    });

    return { ok: true, deviceId: entry.id, workspaces };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Mount a workspace from an owned remote device into this desktop's sidebar
 * (pure remote reference; data and execution remain on the remote machine).
 */
export function mountOwnedDeviceWorkspace(
  params: {
    deviceId: string;
    remoteWorkspaceId: string;
    name?: string;
    rootFolder?: string;
  },
  options?: { devicesPath?: string; storeDir?: string },
): { ok: boolean; localWorkspaceId?: string; error?: string } {
  const key = params.deviceId.trim();
  const remoteWsId = params.remoteWorkspaceId.trim();
  if (!key || !remoteWsId) {
    return { ok: false, error: 'Device ID and remote workspace ID are required.' };
  }
  const entry = collectOwnedSshEntries(options).find(
    (e) => e.id === key || (e.sshHost && e.sshHost === key),
  );
  if (!entry) return { ok: false, error: `设备 "${key}" 未连接。` };

  const storeDir = options?.storeDir ?? DEFAULT_STORE_DIR;
  const existingLocalId = findMountedLocalWorkspaceId(entry, remoteWsId, storeDir);
  if (existingLocalId) {
    return { ok: true, localWorkspaceId: existingLocalId };
  }

  const localWorkspaceId = makeUniqueLocalWorkspaceId(remoteWsId, entry.id, storeDir);
  const config: RemoteVpsWorkspaceConfig = {
    kind: 'vps',
    ...(entry.sshHost ? { sshHost: entry.sshHost } : {}),
    ...(entry.sshPort ? { sshPort: entry.sshPort } : {}),
    remotePort: entry.remotePort,
    ...(entry.endpoint ? { endpoint: entry.endpoint } : {}),
    ...(entry.token ? { token: entry.token } : {}),
    ...(entry.tokenEnv ? { tokenEnv: entry.tokenEnv } : {}),
    remoteWorkspaceId: remoteWsId,
    storage: 'vps',
    runtime: 'vps',
    ...(params.rootFolder?.trim() ? { cwd: params.rootFolder.trim() } : {}),
  };
  saveRemoteWorkspaceConfig(localWorkspaceId, config, storeDir);

  const manifest = readLocalManifest(storeDir);
  const list = Array.isArray(manifest.workspaces) ? [...manifest.workspaces] : [];
  if (!list.some((w) => w && typeof w === 'object' && w.id === localWorkspaceId)) {
    const displayName = params.name?.trim() || remoteWsId;
    list.push({
      id: localWorkspaceId,
      name: displayName,
      ...(params.rootFolder?.trim() ? { rootFolder: params.rootFolder.trim() } : {}),
      createdAt: Date.now(),
    });
    writeLocalManifestAtomic(storeDir, { ...manifest, workspaces: list });
  }

  return { ok: true, localWorkspaceId };
}

/**
 * Unmount a previously mounted remote workspace from this desktop without
 * touching any data on the remote machine.
 */
export function unmountOwnedDeviceWorkspace(
  localWorkspaceId: string,
  options?: { storeDir?: string },
): { ok: boolean; error?: string } {
  const id = localWorkspaceId.trim();
  if (!id) return { ok: false, error: 'Workspace ID is required.' };
  const storeDir = options?.storeDir ?? DEFAULT_STORE_DIR;
  const cfg = getRemoteWorkspaceConfig(id, storeDir);
  if (!cfg) {
    return { ok: false, error: '仅支持解绑已挂载的远端工作区。' };
  }
  removeRemoteWorkspaceConfig(id, storeDir);

  const manifest = readLocalManifest(storeDir);
  if (Array.isArray(manifest.workspaces)) {
    const nextList = manifest.workspaces.filter(
      (w) => !(w && typeof w === 'object' && w.id === id),
    );
    const nextActiveId =
      manifest.activeId === id
        ? (typeof nextList[0]?.id === 'string' ? nextList[0].id : '')
        : manifest.activeId;
    writeLocalManifestAtomic(storeDir, {
      ...manifest,
      workspaces: nextList,
      ...(nextActiveId !== undefined ? { activeId: nextActiveId } : {}),
    });
  }
  return { ok: true };
}
