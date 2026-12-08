import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { PulseStorage, WorkspaceBundle } from '@pulse-coder/storage';
import { createRemoteWorkspaceFiles, openRemoteStorage } from '@pulse-coder/storage/remote';
import type {
  PullDeviceWorkspaceResult,
  PushDeviceWorkspaceResult,
} from '../../../shared/api/remote-vps';
import { resolveRemoteTargetFromConfig } from '../client';
import {
  getRemoteWorkspaceConfig,
  isRemoteStorageEnabled,
  saveRemoteWorkspaceConfig,
  type RemoteVpsWorkspaceConfig,
} from '../config';
import { collectOwnedSshEntries, toDeviceWorkspaceConfigDto } from './index';
import {
  buildImportPayload,
  collectLocalTransferFiles,
  fetchRemoteWorkspaceFileList,
  hasAnyFilePathValue,
  isSafeRelativePath,
  pickUniqueLocalWorkspaceId,
  pickUniqueRemoteWorkspaceId,
  readLocalManifest,
  registerRemoteWorkspaceInManifest,
  rewriteFilePathsInValue,
  writeLocalManifestAtomic,
} from './transfer-helpers';

export { rewriteFilePathsInValue };

const DEFAULT_STORE_DIR = join(homedir(), '.pulse-coder', 'canvas');
const TRANSFER_TIMEOUT_MS = 10 * 60_000;

export interface TransferDeviceDeps {
  localStorage: PulseStorage | null;
  storeDir?: string;
  devicesPath?: string;
}

interface TransferSource {
  bundle: WorkspaceBundle;
  sourceWorkspaceId: string;
  sourceWorkspaceDir?: string;
  sourceRootFolder?: string;
  files: string[];
  readFileBytes: (relPosix: string) => Promise<Uint8Array | null>;
  close: () => Promise<void>;
}

async function openRemoteSource(
  sourceWorkspaceId: string,
  sourceConfig: RemoteVpsWorkspaceConfig,
  cacheKey: string,
): Promise<{ ok: true; source: TransferSource } | { ok: false; error: string }> {
  const sourceTarget = await resolveRemoteTargetFromConfig(cacheKey, sourceConfig);
  const transfer = {
    endpoint: sourceTarget.endpoint,
    token: sourceTarget.token,
    timeoutMs: TRANSFER_TIMEOUT_MS,
  };
  const sourceStorage = await openRemoteStorage(transfer);
  const sourceFiles = createRemoteWorkspaceFiles(transfer);
  try {
    const bundle = await sourceStorage.workspaces.readBundle(sourceWorkspaceId);
    if (!bundle) {
      await sourceStorage.close();
      return { ok: false, error: `源设备工作区 "${sourceWorkspaceId}" 不存在。` };
    }
    const remoteList = await fetchRemoteWorkspaceFileList(
      sourceTarget.endpoint,
      sourceTarget.token,
      sourceWorkspaceId,
    );
    if (!remoteList.supported && hasAnyFilePathValue(bundle)) {
      await sourceStorage.close();
      return {
        ok: false,
        error: '源设备的守护进程版本较旧，不支持读取工作区文件列表。请先在“设备”设置中更新源设备后再重试。',
      };
    }
    let sourceRootFolder = sourceConfig.cwd?.trim() || undefined;
    if (!sourceRootFolder) {
      const sourceManifest = await sourceStorage.canvas.read('__workspaces__').catch(() => null);
      const rawList = sourceManifest?.metadata?.workspaces;
      if (Array.isArray(rawList)) {
        const match = (rawList as Array<Record<string, unknown>>).find(
          (w) => w && w.id === sourceWorkspaceId,
        );
        if (typeof match?.rootFolder === 'string' && match.rootFolder.trim()) {
          sourceRootFolder = match.rootFolder.trim();
        }
      }
    }
    return {
      ok: true,
      source: {
        bundle,
        sourceWorkspaceId,
        sourceWorkspaceDir: remoteList.workspaceDir,
        sourceRootFolder,
        files: remoteList.files,
        readFileBytes: async (relPosix) => {
          const file = await sourceFiles.readBytes(
            sourceFiles.uriForPath(`${sourceWorkspaceId}/${relPosix}`),
          );
          return file ? file.bytes : null;
        },
        close: () => sourceStorage.close(),
      },
    };
  } catch (error) {
    await sourceStorage.close();
    throw error;
  }
}

/**
 * Copy a single workspace (from local storage OR from another owned remote device /
 * mounted remote VPS) directly to a target owned device or VPS.
 * Source data remains untouched, and remote-to-remote transfers do not pollute local storage.
 */
export async function pushWorkspaceToOwnedDevice(
  params: {
    localWorkspaceId?: string;
    sourceDeviceId?: string;
    sourceWorkspaceId?: string;
    deviceId: string;
    name?: string;
    remoteWorkspaceId?: string;
    targetRootFolder?: string;
    switchMountToTarget?: boolean;
  },
  deps: TransferDeviceDeps,
): Promise<PushDeviceWorkspaceResult> {
  const localWorkspaceId = params.localWorkspaceId?.trim() ?? '';
  const sourceDeviceKey = params.sourceDeviceId?.trim() ?? '';
  const explicitSourceWsId = params.sourceWorkspaceId?.trim() ?? '';
  const targetRootFolder = params.targetRootFolder?.trim() || undefined;
  const deviceKey = params.deviceId.trim();
  if ((!localWorkspaceId && !explicitSourceWsId) || !deviceKey) {
    return { ok: false, error: 'Workspace ID and target device ID are required.' };
  }

  const storeDir = deps.storeDir ?? DEFAULT_STORE_DIR;
  const ownedEntries = collectOwnedSshEntries({ devicesPath: deps.devicesPath, storeDir });
  const targetEntry = ownedEntries.find(
    (e) => e.id === deviceKey || (e.sshHost && e.sshHost === deviceKey),
  );
  if (!targetEntry) {
    return { ok: false, error: `目标设备 "${deviceKey}" 未连接。` };
  }

  let source: TransferSource | null = null;
  let displayName = params.name?.trim() || '';

  try {
    if (sourceDeviceKey) {
      const sourceEntry = ownedEntries.find(
        (e) => e.id === sourceDeviceKey || (e.sshHost && e.sshHost === sourceDeviceKey),
      );
      if (!sourceEntry) {
        return { ok: false, error: `源设备 "${sourceDeviceKey}" 未连接。` };
      }
      const sourceWsId = explicitSourceWsId || localWorkspaceId;
      const opened = await openRemoteSource(
        sourceWsId,
        toDeviceWorkspaceConfigDto(sourceEntry),
        `__push_src_${sourceEntry.id}`,
      );
      if (!opened.ok) return opened;
      source = opened.source;
      displayName = displayName || sourceWsId;
    } else {
      const manifest = readLocalManifest(storeDir);
      const manifestItem = (manifest.workspaces ?? []).find((w) => w && w.id === localWorkspaceId);
      displayName =
        displayName ||
        (typeof manifestItem?.name === 'string' && manifestItem.name.trim()) ||
        localWorkspaceId;
      const localRootFolder =
        typeof manifestItem?.rootFolder === 'string' && manifestItem.rootFolder.trim()
          ? manifestItem.rootFolder.trim()
          : undefined;

      const remoteCfg = getRemoteWorkspaceConfig(localWorkspaceId, storeDir);
      if (remoteCfg && isRemoteStorageEnabled(remoteCfg)) {
        const sourceWsId = remoteCfg.remoteWorkspaceId?.trim() || localWorkspaceId;
        const opened = await openRemoteSource(
          sourceWsId,
          remoteCfg,
          `__push_src_ws_${localWorkspaceId}`,
        );
        if (!opened.ok) return opened;
        source = opened.source;
        if (!source.sourceRootFolder && localRootFolder) {
          source.sourceRootFolder = localRootFolder;
        }
      } else {
        if (!deps.localStorage) {
          return { ok: false, error: 'Local SQLite storage is not active.' };
        }
        const bundle = await deps.localStorage.workspaces.readBundle(localWorkspaceId);
        if (!bundle) {
          return { ok: false, error: `本地工作区 "${localWorkspaceId}" 不存在。` };
        }
        const localWorkspaceDir = join(storeDir, localWorkspaceId);
        const localRelFiles = await collectLocalTransferFiles(localWorkspaceDir);
        source = {
          bundle,
          sourceWorkspaceId: localWorkspaceId,
          sourceWorkspaceDir: localWorkspaceDir,
          sourceRootFolder: localRootFolder,
          files: localRelFiles,
          readFileBytes: (relPosix) => readFile(join(localWorkspaceDir, ...relPosix.split('/'))),
          close: async () => undefined,
        };
      }
    }

    const target = await resolveRemoteTargetFromConfig(
      `__push_${targetEntry.id}`,
      toDeviceWorkspaceConfigDto(targetEntry),
    );
    const transfer = {
      endpoint: target.endpoint,
      token: target.token,
      timeoutMs: TRANSFER_TIMEOUT_MS,
    };
    const remoteStorage = await openRemoteStorage(transfer);
    const remoteFiles = createRemoteWorkspaceFiles(transfer);

    try {
      const remoteWorkspaceId = await pickUniqueRemoteWorkspaceId(
        remoteStorage,
        params.remoteWorkspaceId?.trim() || source.sourceWorkspaceId,
      );
      const targetList = await fetchRemoteWorkspaceFileList(
        target.endpoint,
        target.token,
        remoteWorkspaceId,
      );

      let uploadedFiles = 0;
      for (const relPosix of source.files) {
        if (!isSafeRelativePath(relPosix)) continue;
        const bytes = await source.readFileBytes(relPosix);
        if (!bytes) continue;
        const remoteUri = remoteFiles.uriForPath(`${remoteWorkspaceId}/${relPosix}`);
        await remoteFiles.write(remoteUri, bytes);
        uploadedFiles += 1;
      }

      const importPayload = buildImportPayload(
        remoteWorkspaceId,
        source.bundle,
        source.sourceWorkspaceDir,
        targetList.workspaceDir,
        source.sourceRootFolder,
        targetRootFolder,
      );
      const receipt = await remoteStorage.workspaces.importBundle(importPayload);
      await registerRemoteWorkspaceInManifest(remoteStorage, {
        id: remoteWorkspaceId,
        name: displayName,
        ...(targetRootFolder ? { rootFolder: targetRootFolder } : {}),
      }).catch(() => undefined);

      let switchedMount = false;
      if (params.switchMountToTarget && localWorkspaceId) {
        saveRemoteWorkspaceConfig(
          localWorkspaceId,
          {
            ...toDeviceWorkspaceConfigDto(targetEntry),
            remoteWorkspaceId,
            storage: 'vps',
            runtime: 'vps',
            ...(targetRootFolder ? { cwd: targetRootFolder } : {}),
          },
          storeDir,
        );
        switchedMount = true;
      }

      return {
        ok: true,
        deviceId: targetEntry.id,
        remoteWorkspaceId,
        workspaceName: displayName,
        uploadedFiles,
        conversationCount: source.bundle.conversations.length,
        canvasRevision: receipt.revision,
        ...(switchedMount ? { switchedMount: true } : {}),
      };
    } finally {
      await remoteStorage.close();
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    await source?.close();
  }
}

/**
 * Pull a remote workspace from an owned device or VPS into local storage as a
 * standalone local canvas (including structure, conversations, notes, and attachments).
 */
export async function pullWorkspaceFromOwnedDevice(
  params: {
    deviceId: string;
    remoteWorkspaceId: string;
    name?: string;
  },
  deps: TransferDeviceDeps,
): Promise<PullDeviceWorkspaceResult> {
  if (!deps.localStorage) {
    return { ok: false, error: 'Local SQLite storage is not active.' };
  }
  const deviceKey = params.deviceId.trim();
  const remoteWorkspaceId = params.remoteWorkspaceId.trim();
  if (!deviceKey || !remoteWorkspaceId) {
    return { ok: false, error: 'Device ID and remote workspace ID are required.' };
  }
  const storeDir = deps.storeDir ?? DEFAULT_STORE_DIR;
  const entry = collectOwnedSshEntries({ devicesPath: deps.devicesPath, storeDir }).find(
    (e) => e.id === deviceKey || (e.sshHost && e.sshHost === deviceKey),
  );
  if (!entry) {
    return { ok: false, error: `设备 "${deviceKey}" 未连接。` };
  }

  const target = await resolveRemoteTargetFromConfig(
    `__pull_${entry.id}`,
    toDeviceWorkspaceConfigDto(entry),
  );
  const transfer = { endpoint: target.endpoint, token: target.token, timeoutMs: TRANSFER_TIMEOUT_MS };
  const remoteStorage = await openRemoteStorage(transfer);
  const remoteFiles = createRemoteWorkspaceFiles(transfer);

  const localWorkspaceId = pickUniqueLocalWorkspaceId(remoteWorkspaceId, entry.id, storeDir);
  const finalDir = join(storeDir, localWorkspaceId);
  const stagingDir = join(
    storeDir,
    `.pull-${localWorkspaceId}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`,
  );
  let ownsFinalDir = false;

  try {
    const bundle = await remoteStorage.workspaces.readBundle(remoteWorkspaceId);
    if (!bundle) {
      return { ok: false, error: `远端工作区 "${remoteWorkspaceId}" 不存在。` };
    }

    const remoteList = await fetchRemoteWorkspaceFileList(
      target.endpoint,
      target.token,
      remoteWorkspaceId,
    );
    if (!remoteList.supported && hasAnyFilePathValue(bundle)) {
      return {
        ok: false,
        error: '目标设备的守护进程版本较旧，不支持拉取工作区文件。请先在“设备”设置中更新该设备后再重试。',
      };
    }

    await mkdir(stagingDir, { recursive: true });
    let downloadedFiles = 0;
    for (const relPosix of remoteList.files) {
      if (!isSafeRelativePath(relPosix)) continue;
      const targetPath = resolve(stagingDir, relPosix);
      const rel = relative(stagingDir, targetPath);
      if (rel.startsWith('..') || isAbsolute(rel)) continue;
      const remoteUri = remoteFiles.uriForPath(`${remoteWorkspaceId}/${relPosix}`);
      const file = await remoteFiles.readBytes(remoteUri);
      if (!file) continue;
      await mkdir(dirname(targetPath), { recursive: true });
      await writeFile(targetPath, file.bytes);
      downloadedFiles += 1;
    }

    const existingFinal = await stat(finalDir).catch(() => null);
    if (existingFinal) {
      throw new Error(`Local workspace directory already exists: ${finalDir}`);
    }
    await rename(stagingDir, finalDir);
    ownsFinalDir = true;

    const importPayload = buildImportPayload(
      localWorkspaceId,
      bundle,
      remoteList.workspaceDir,
      finalDir,
    );
    const receipt = await deps.localStorage.workspaces.importBundle(importPayload);

    const displayName = params.name?.trim() || remoteWorkspaceId;
    const manifest = readLocalManifest(storeDir);
    const list = Array.isArray(manifest.workspaces) ? [...manifest.workspaces] : [];
    if (!list.some((w) => w && typeof w === 'object' && w.id === localWorkspaceId)) {
      list.push({
        id: localWorkspaceId,
        name: displayName,
        createdAt: Date.now(),
      });
      writeLocalManifestAtomic(storeDir, {
        ...manifest,
        workspaces: list,
        folders: Array.isArray(manifest.folders) ? manifest.folders : [],
      });
    }

    return {
      ok: true,
      deviceId: entry.id,
      localWorkspaceId,
      workspaceName: displayName,
      downloadedFiles,
      conversationCount: bundle.conversations.length,
      canvasRevision: receipt.revision,
    };
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    if (ownsFinalDir) {
      await rm(finalDir, { recursive: true, force: true }).catch(() => undefined);
    }
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    await remoteStorage.close();
  }
}
