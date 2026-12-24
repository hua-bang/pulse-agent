import { mkdir, readdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  isStorageError,
  type PulseStorage,
  type StorageChange,
  type WorkspaceFiles,
} from '@pulse-coder/storage';
import type { StorageRpcRequest } from '@pulse-coder/storage/remote';
import { isPathWithin, readJsonBody, resolveRemoteFilePath, sendJson, writeSseFrame } from './auth.js';

/** Files travel as base64 JSON (+33%), so this admits attachments up to about 190 MB. */
const MAX_FILE_BODY_BYTES = 256 * 1024 * 1024;
const MAX_RPC_BODY_BYTES = 128 * 1024 * 1024;
import {
  canWriteWorkspace,
  GLOBAL_CHAT_SCOPE_ID,
  isRemoteFileUriAllowed,
  isRpcCallAllowed,
  isSafeWorkspaceId,
  resolveStorageScopeId,
  type AuthPrincipal,
} from './shares.js';
import {
  mergeWorkspaceManifestSnapshot,
  readDiskWorkspaceManifest,
  readRemoteMountedWorkspaceIds,
} from './workspace-manifest.js';

class ForbiddenRpcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ForbiddenRpcError';
  }
}

function normalizeConversationSessionMeta<T>(record: T, fallbackScopeId?: unknown): T {
  if (!record || typeof record !== 'object') return record;
  const rec = record as Record<string, unknown>;
  const meta =
    rec.metadata && typeof rec.metadata === 'object' && !Array.isArray(rec.metadata)
      ? (rec.metadata as Record<string, unknown>)
      : {};
  const existing =
    meta.session && typeof meta.session === 'object' && !Array.isArray(meta.session)
      ? (meta.session as Record<string, unknown>)
      : null;
  if (existing && typeof existing.startedAt === 'string' && typeof existing.workspaceId === 'string') {
    return record;
  }
  const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId : '';
  const workspaceId =
    (typeof existing?.workspaceId === 'string' && existing.workspaceId)
    || (typeof rec.scopeId === 'string' && rec.scopeId)
    || (typeof fallbackScopeId === 'string' && fallbackScopeId)
    || 'default';
  const startedAt =
    (typeof existing?.startedAt === 'string' && existing.startedAt)
    || (typeof meta.updatedAt === 'number' ? new Date(meta.updatedAt).toISOString() : undefined)
    || (typeof meta.date === 'string' && meta.date.length >= 10 ? `${meta.date.slice(0, 10)}T00:00:00.000Z` : undefined)
    || new Date().toISOString();
  const title = typeof meta.title === 'string' && meta.title ? meta.title : undefined;
  return {
    ...rec,
    metadata: {
      ...meta,
      session: {
        ...(existing ?? {}),
        ...(sessionId ? { sessionId } : {}),
        workspaceId,
        startedAt,
        ...(title ? { title } : {}),
      },
    },
  } as T;
}

async function isTargetWithinRealScope(
  dataDir: string,
  scopeRoot: string,
  targetPath: string,
): Promise<boolean> {
  const realDataDir = await realpath(dataDir).catch(() => resolve(dataDir));
  const resolvedScope = resolve(scopeRoot);
  let realScope: string;
  let scopeExists = true;
  try {
    realScope = await realpath(resolvedScope);
    if (!isPathWithin(realDataDir, realScope)) return false;
  } catch {
    scopeExists = false;
    realScope = resolvedScope;
  }

  let cursor = resolve(targetPath);
  while (true) {
    try {
      const realCursor = await realpath(cursor);
      if (scopeExists && isPathWithin(resolvedScope, cursor)) {
        return isPathWithin(realScope, realCursor);
      }
      return isPathWithin(realDataDir, realCursor);
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return false;
      cursor = parent;
    }
  }
}

function statusForStorageError(code: string): number {
  switch (code) {
    case 'invalid_argument':
      return 400;
    case 'not_found':
      return 404;
    case 'revision_conflict':
    case 'file_write_conflict':
      return 409;
    case 'storage_busy':
      return 503;
    default:
      return 500;
  }
}

function sendStorageError(res: ServerResponse, error: unknown): void {
  if (error instanceof ForbiddenRpcError) {
    sendJson(res, 403, {
      ok: false,
      code: 'forbidden',
      message: error.message,
    });
    return;
  }
  if (isStorageError(error)) {
    sendJson(res, statusForStorageError(error.code), {
      ok: false,
      code: error.code,
      message: error.message,
    });
    return;
  }
  sendJson(res, 500, {
    ok: false,
    code: 'storage_unavailable',
    message: error instanceof Error ? error.message : String(error),
  });
}

async function dispatchRpc(
  storage: PulseStorage,
  principal: AuthPrincipal,
  method: string,
  args: unknown[],
  dataDir?: string,
  ownDaemonToken?: string,
): Promise<unknown> {
  const a = args as any[];
  switch (method) {
    case 'canvas.read': {
      const snap = await storage.canvas.read(a[0]);
      if (a[0] === '__workspaces__' && dataDir) {
        const disk = await readDiskWorkspaceManifest(dataDir, ownDaemonToken);
        const merged = mergeWorkspaceManifestSnapshot(snap, disk);
        if (merged && principal.kind === 'admin' && Array.isArray(merged.metadata?.workspaces)) {
          const remoteIds = await readRemoteMountedWorkspaceIds(dataDir, ownDaemonToken);
          if (remoteIds.size > 0) {
            return {
              ...merged,
              metadata: {
                ...merged.metadata,
                workspaces: (merged.metadata.workspaces as Array<{ id?: unknown }>).filter(
                  (w) => !(typeof w?.id === 'string' && remoteIds.has(w.id.trim())),
                ),
              },
            };
          }
        }
        return merged;
      }
      return snap;
    }
    case 'canvas.list': {
      const page = await storage.canvas.list(a[0]);
      if (dataDir && principal.kind === 'admin' && page && Array.isArray(page.items)) {
        const remoteIds = await readRemoteMountedWorkspaceIds(dataDir, ownDaemonToken);
        if (remoteIds.size > 0) {
          return {
            ...page,
            items: page.items.filter((item) => !remoteIds.has(item.workspaceId)),
          };
        }
      }
      return page;
    }
    case 'canvas.summaries': {
      const rawIds = Array.isArray(a[0]) ? a[0] : [];
      const ids = rawIds
        .filter((id): id is string => typeof id === 'string' && id.trim().length > 0 && id !== '__workspaces__')
        .slice(0, 200);
      const summaries: Record<string, {
        nodeCount: number;
        boxes: Array<{ x: number; y: number; w: number; h: number; type: string; color?: string }>;
        frames?: Array<{ x: number; y: number; w: number; h: number; type: string; color?: string }>;
      } | null> = {};
      const toBox = (p: Record<string, unknown>) => ({
        x: typeof p.x === 'number' && Number.isFinite(p.x) ? p.x : 0,
        y: typeof p.y === 'number' && Number.isFinite(p.y) ? p.y : 0,
        w: typeof p.width === 'number' && Number.isFinite(p.width) ? p.width : 240,
        h: typeof p.height === 'number' && Number.isFinite(p.height) ? p.height : 160,
        type: typeof p.type === 'string' ? p.type : 'note',
        ...(typeof p.color === 'string' && p.color ? { color: p.color } : {}),
      });
      for (const wsId of ids) {
        try {
          const snap = await storage.canvas.read(wsId);
          if (!snap) {
            summaries[wsId] = null;
            continue;
          }
          const placements = Array.isArray(snap.placements) ? snap.placements : [];
          const frames = placements.filter((p) => p.type === 'frame').slice(0, 6).map(toBox);
          const boxes = placements.filter((p) => p.type !== 'frame').slice(0, 8).map(toBox);
          summaries[wsId] = {
            nodeCount: placements.length,
            boxes,
            ...(frames.length > 0 ? { frames } : {}),
          };
        } catch {
          summaries[wsId] = null;
        }
      }
      return summaries;
    }
    case 'canvas.readNode':
      return storage.canvas.readNode(a[0], a[1]);
    case 'canvas.listNodes':
      return storage.canvas.listNodes(a[0], a[1]);
    case 'canvas.commit': {
      const input = a[0];
      if (
        input &&
        typeof input === 'object' &&
        input.workspaceId === '__workspaces__' &&
        input.expectedRevision === 0 &&
        dataDir
      ) {
        const existing = await storage.canvas.read('__workspaces__');
        if (!existing) {
          const { expectedGeneration: _ignoredGen, ...rest } = input as Record<string, unknown>;
          return storage.canvas.commit({ ...rest, expectedRevision: null } as typeof input);
        }
      }
      return storage.canvas.commit(input);
    }
    case 'canvas.remove':
      return storage.canvas.remove(a[0], a[1]);

    case 'workspaces.readBundle':
      return storage.workspaces.readBundle(a[0]);
    case 'workspaces.importBundle':
      return storage.workspaces.importBundle(a[0]);
    case 'workspaces.trashBundle':
      return storage.workspaces.trashBundle(a[0]);
    case 'workspaces.getTrashed':
      return storage.workspaces.getTrashed(a[0]);
    case 'workspaces.listTrashed':
      return storage.workspaces.listTrashed(a[0]);
    case 'workspaces.restoreBundle':
      return storage.workspaces.restoreBundle(a[0], a[1], a[2]);
    case 'workspaces.removeBundle':
      return storage.workspaces.removeBundle(a[0], a[1], a[2], a[3]);

    case 'conversations.read': {
      const requestedScope = typeof a[0] === 'string' ? a[0] : '';
      const storageScope = resolveStorageScopeId(principal, requestedScope);
      const snap = await storage.conversations.read(storageScope, a[1]);
      const normalized = normalizeConversationSessionMeta(snap, requestedScope);
      if (normalized && storageScope !== requestedScope) {
        return { ...normalized, scopeId: requestedScope };
      }
      return normalized;
    }
    case 'conversations.readTail': {
      const requestedScope = typeof a[0] === 'string' ? a[0] : '';
      const storageScope = resolveStorageScopeId(principal, requestedScope);
      const snap = storage.conversations.readTail
        ? await storage.conversations.readTail(storageScope, a[1], a[2])
        : await storage.conversations.read(storageScope, a[1]);
      const normalized = normalizeConversationSessionMeta(snap, requestedScope);
      if (normalized && storageScope !== requestedScope) {
        return { ...normalized, scopeId: requestedScope };
      }
      return normalized;
    }
    case 'conversations.readActiveTail': {
      const requestedScope = typeof a[0] === 'string' ? a[0] : '';
      const storageScope = resolveStorageScopeId(principal, requestedScope);
      const scope = await storage.conversationScopes.read(storageScope);
      let activeId = scope?.currentSessionId ?? null;
      if (!activeId) {
        const page = await storage.conversations.list(storageScope, { limit: 1 });
        activeId = page.items[0]?.sessionId ?? null;
      }
      if (!activeId) return { sessionId: null, snapshot: null };
      const snap = storage.conversations.readTail
        ? await storage.conversations.readTail(storageScope, activeId, a[1])
        : await storage.conversations.read(storageScope, activeId);
      const normalized = normalizeConversationSessionMeta(snap, requestedScope);
      return {
        sessionId: activeId,
        snapshot: normalized && storageScope !== requestedScope
          ? { ...normalized, scopeId: requestedScope }
          : normalized,
      };
    }
    case 'conversations.list': {
      const requestedScope = typeof a[0] === 'string' ? a[0] : '';
      const storageScope = resolveStorageScopeId(principal, requestedScope);
      const page = await storage.conversations.list(storageScope, a[1]);
      if (!page || !Array.isArray(page.items)) return page;
      return {
        ...page,
        items: page.items.map((item) => {
          const normalized = normalizeConversationSessionMeta(item, requestedScope);
          return storageScope !== requestedScope ? { ...normalized, scopeId: requestedScope } : normalized;
        }),
      };
    }
    case 'conversations.commit': {
      const input = a[0] && typeof a[0] === 'object' ? { ...a[0] } : a[0];
      if (input && typeof input.scopeId === 'string') {
        const storageScope = resolveStorageScopeId(principal, input.scopeId);
        if (storageScope !== input.scopeId) input.scopeId = storageScope;
      }
      return storage.conversations.commit(input);
    }
    case 'conversations.remove': {
      const requestedScope = typeof a[0] === 'string' ? a[0] : '';
      return storage.conversations.remove(resolveStorageScopeId(principal, requestedScope), a[1], a[2]);
    }

    case 'conversationScopes.read': {
      const requestedScope = typeof a[0] === 'string' ? a[0] : '';
      const storageScope = resolveStorageScopeId(principal, requestedScope);
      const snap = await storage.conversationScopes.read(storageScope);
      return snap && storageScope !== requestedScope ? { ...snap, scopeId: requestedScope } : snap;
    }
    case 'conversationScopes.list':
      return storage.conversationScopes.list(a[0]);
    case 'conversationScopes.commit': {
      const input = a[0] && typeof a[0] === 'object' ? { ...a[0] } : a[0];
      if (input && typeof input.scopeId === 'string') {
        const storageScope = resolveStorageScopeId(principal, input.scopeId);
        if (storageScope !== input.scopeId) input.scopeId = storageScope;
      }
      return storage.conversationScopes.commit(input);
    }

    case 'fileWrites.get': {
      const record = await storage.fileWrites.get(a[0]);
      if (principal.kind === 'share' && record && record.workspaceId !== principal.share.workspaceId) {
        throw new ForbiddenRpcError('Share token cannot access fileWrites outside its workspace');
      }
      return record;
    }
    case 'fileWrites.list': {
      if (principal.kind === 'share') {
        const request =
          a[0] && typeof a[0] === 'object'
            ? { ...a[0], workspaceId: principal.share.workspaceId }
            : { workspaceId: principal.share.workspaceId };
        return storage.fileWrites.list(request);
      }
      return storage.fileWrites.list(a[0]);
    }
    case 'fileWrites.settle': {
      if (principal.kind === 'share') {
        const existing = await storage.fileWrites.get(a[0]);
        if (existing && existing.workspaceId !== principal.share.workspaceId) {
          throw new ForbiddenRpcError('Share token cannot settle fileWrites outside its workspace');
        }
      }
      return storage.fileWrites.settle(a[0], a[1]);
    }

    case 'changes.read': {
      const page = await storage.changes.read(a[0]);
      if (principal.kind === 'share') {
        const shareGlobal = resolveStorageScopeId(principal, GLOBAL_CHAT_SCOPE_ID);
        return {
          ...page,
          items: page.items
            .filter((item) => item.scopeId === principal.share.workspaceId || item.scopeId === shareGlobal)
            .map((item) => (item.scopeId === shareGlobal ? { ...item, scopeId: GLOBAL_CHAT_SCOPE_ID } : item)),
        };
      }
      return page;
    }
    case 'changes.latestCursor':
      return storage.changes.latestCursor();

    case 'backup':
      return storage.backup(a[0]);
    case 'checkIntegrity':
      return storage.checkIntegrity();
    default:
      return Promise.reject(
        Object.assign(new Error(`Unknown storage RPC method: ${method}`), {
          code: 'invalid_argument',
        }),
      );
  }
}

async function syncDiskWorkspaceManifest(
  dataDir: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  const manifestPath = join(dataDir, '__workspaces__.json');
  let disk: Record<string, unknown>;
  try {
    const raw = await readFile(manifestPath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    disk = parsed;
  } catch {
    // Pure headless VPS without a Desktop __workspaces__.json file: nothing to mirror.
    return;
  }

  const incomingWorkspaces = Array.isArray(metadata.workspaces)
    ? (metadata.workspaces as Array<Record<string, unknown>>)
    : [];
  const deletedIds = new Set<string>(
    Array.isArray(metadata.deletedIds)
      ? (metadata.deletedIds as unknown[]).filter(
          (v): v is string => typeof v === 'string' && v.trim().length > 0,
        )
      : [],
  );

  const merged = new Map<string, Record<string, unknown>>();
  const diskWorkspaces = Array.isArray(disk.workspaces)
    ? (disk.workspaces as Array<Record<string, unknown>>)
    : [];
  for (const item of diskWorkspaces) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id || deletedIds.has(id)) continue;
    merged.set(id, { ...item, id });
  }
  for (const item of incomingWorkspaces) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id || deletedIds.has(id)) continue;
    merged.set(id, { ...item, id });
  }

  const nextDisk: Record<string, unknown> = {
    ...disk,
    workspaces: [...merged.values()],
    ...(Array.isArray(metadata.folders) ? { folders: metadata.folders } : {}),
  };
  const tmpPath = `${manifestPath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify(nextDisk, null, 2)}\n`, 'utf8');
  await rename(tmpPath, manifestPath);
}

export async function handleStorageRpc(
  req: IncomingMessage,
  res: ServerResponse,
  storage: PulseStorage,
  principal: AuthPrincipal,
  onMutation?: () => void,
  onManifestWorkspaces?: (entries: ReadonlyArray<{ id: string; rootFolder?: string }>) => Promise<void>,
  dataDir?: string,
  ownDaemonToken?: string,
): Promise<void> {
  try {
    // Workspace import carries whole conversation histories in one call.
    const body = await readJsonBody<StorageRpcRequest>(req, MAX_RPC_BODY_BYTES);
    if (!body || typeof body.method !== 'string' || !Array.isArray(body.args)) {
      sendJson(res, 400, {
        ok: false,
        code: 'invalid_argument',
        message: 'RPC body must contain method and args[]',
      });
      return;
    }
    if (!isRpcCallAllowed(principal, body.method, body.args)) {
      sendJson(res, 403, {
        ok: false,
        code: 'forbidden',
        message: `Insufficient permissions for storage RPC method: ${body.method}`,
      });
      return;
    }
    const result = await dispatchRpc(storage, principal, body.method, body.args, dataDir, ownDaemonToken);

    if (
      principal.kind === 'admin' &&
      body.method === 'canvas.commit' &&
      body.args[0] &&
      typeof body.args[0] === 'object'
    ) {
      const commitArg = body.args[0] as { workspaceId?: unknown; metadata?: Record<string, unknown> };
      if (commitArg.workspaceId === '__workspaces__' && commitArg.metadata && Array.isArray(commitArg.metadata.workspaces)) {
        if (dataDir) {
          await syncDiskWorkspaceManifest(dataDir, commitArg.metadata).catch(() => undefined);
        }
        if (onManifestWorkspaces) {
          const entries: Array<{ id: string; rootFolder?: string }> = [];
          for (const item of commitArg.metadata.workspaces) {
            if (!item || typeof item !== 'object') continue;
            const rec = item as { id?: unknown; rootFolder?: unknown };
            const id = typeof rec.id === 'string' ? rec.id.trim() : '';
            const rootFolder = typeof rec.rootFolder === 'string' ? rec.rootFolder.trim() : '';
            if (id && rootFolder) entries.push({ id, rootFolder });
          }
          if (entries.length > 0) {
            await onManifestWorkspaces(entries).catch(() => undefined);
          }
        }
      }
    }
    if (
      body.method.endsWith('.commit') ||
      body.method.endsWith('.remove') ||
      body.method.includes('Bundle')
    ) {
      onMutation?.();
    }
    sendJson(res, 200, { ok: true, result });
  } catch (error) {
    sendStorageError(res, error);
  }
}

const SKIPPED_TRANSFER_ENTRIES = new Set([
  '.DS_Store',
  '.workspace-import.json',
  'canvas.json',
  'canvas.json.bak',
  '__locks__',
  '__storage-backup__',
]);

async function listTransferableWorkspaceFiles(workspaceDir: string): Promise<string[]> {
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
      if (!relPosix || relPosix.startsWith('..')) continue;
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

export async function handleFileRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  dataDir: string,
  files: WorkspaceFiles,
  principal: AuthPrincipal,
  onFileChanged?: (scopeId: string, uri: string, relPath: string, version: string) => void,
): Promise<void> {
  if (req.method === 'GET' && url.searchParams.get('list') === '1') {
    if (principal.kind !== 'admin') {
      sendJson(res, 403, {
        ok: false,
        code: 'forbidden',
        message: 'Listing workspace files requires admin token',
      });
      return;
    }
    const workspaceId = (url.searchParams.get('workspaceId') ?? '').trim();
    if (!isSafeWorkspaceId(workspaceId)) {
      sendJson(res, 400, {
        ok: false,
        code: 'invalid_argument',
        message: `Invalid workspaceId: ${workspaceId}`,
      });
      return;
    }
    const workspaceDir = resolve(dataDir, workspaceId);
    if (!isPathWithin(dataDir, workspaceDir) || !(await isTargetWithinRealScope(dataDir, workspaceDir, workspaceDir))) {
      sendJson(res, 400, {
        ok: false,
        code: 'invalid_argument',
        message: `Workspace directory is outside dataDir: ${workspaceId}`,
      });
      return;
    }
    try {
      const listed = await listTransferableWorkspaceFiles(workspaceDir);
      sendJson(res, 200, { ok: true, workspaceDir, files: listed });
    } catch (error) {
      sendStorageError(res, error);
    }
    return;
  }

  const remoteUri = url.searchParams.get('uri') ?? '';
  if (!isRemoteFileUriAllowed(principal, remoteUri, dataDir)) {
    sendJson(res, 403, {
      ok: false,
      code: 'forbidden',
      message: 'Share token cannot access files outside its workspace',
    });
    return;
  }
  if ((req.method === 'PUT' || req.method === 'DELETE') && !canWriteWorkspace(principal)) {
    sendJson(res, 403, {
      ok: false,
      code: 'forbidden',
      message: 'Viewer token has read-only file access',
    });
    return;
  }
  const resolved = resolveRemoteFilePath(dataDir, remoteUri);
  if (!resolved) {
    sendJson(res, 400, {
      ok: false,
      code: 'invalid_argument',
      message: `Invalid remote file URI: ${remoteUri}`,
    });
    return;
  }
  if (principal.kind === 'share') {
    const wsRoot = join(dataDir, principal.share.workspaceId);
    if (!(await isTargetWithinRealScope(dataDir, wsRoot, resolved))) {
      sendJson(res, 403, {
        ok: false,
        code: 'forbidden',
        message: 'Share token cannot access files outside its workspace',
      });
      return;
    }
  }
  const localUri = files.uriForPath(resolved);

  try {
    if (req.method === 'GET') {
      const file = await files.readBytes(localUri);
      if (!file) {
        sendJson(res, 404, {
          ok: false,
          code: 'not_found',
          message: `File not found: ${remoteUri}`,
        });
        return;
      }
      if (url.searchParams.get('raw') === '1') {
        const lower = resolved.toLowerCase();
        const contentType = lower.endsWith('.png')
          ? 'image/png'
          : lower.endsWith('.jpg') || lower.endsWith('.jpeg')
            ? 'image/jpeg'
            : lower.endsWith('.webp')
              ? 'image/webp'
              : lower.endsWith('.gif')
                ? 'image/gif'
                : lower.endsWith('.svg')
                  ? 'image/svg+xml'
                  : lower.endsWith('.avif')
                    ? 'image/avif'
                    : lower.endsWith('.ico')
                      ? 'image/x-icon'
                      : lower.endsWith('.bmp')
                        ? 'image/bmp'
                        : lower.endsWith('.pdf')
                          ? 'application/pdf'
                          : 'application/octet-stream';
        const buf = Buffer.from(file.bytes);
        res.writeHead(200, {
          'Content-Type': contentType,
          'Content-Length': buf.byteLength,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'private, max-age=3600',
          ...(contentType === 'image/svg+xml' ? { 'Content-Security-Policy': 'sandbox' } : {}),
        });
        res.end(buf);
        return;
      }
      sendJson(res, 200, {
        ok: true,
        uri: remoteUri,
        version: file.version,
        base64: Buffer.from(file.bytes).toString('base64'),
      });
      return;
    }

    if (req.method === 'PUT') {
      const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
      let payloadBytes: Buffer;
      let expectedVersionOpt: { expectedVersion: string | null } | undefined;
      if (!contentType.includes('application/json')) {
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of req) {
          const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
          total += buf.length;
          if (total > MAX_FILE_BODY_BYTES) {
            throw new Error(`Request body exceeded ${MAX_FILE_BODY_BYTES} bytes`);
          }
          chunks.push(buf);
        }
        payloadBytes = Buffer.concat(chunks);
        const queryExpected = url.searchParams.get('expectedVersion');
        if (queryExpected !== null) {
          expectedVersionOpt = { expectedVersion: queryExpected || null };
        }
      } else {
        const body = await readJsonBody<{ base64?: string; expectedVersion?: string | null }>(
          req,
          MAX_FILE_BODY_BYTES,
        );
        if (typeof body.base64 !== 'string') {
          sendJson(res, 400, {
            ok: false,
            code: 'invalid_argument',
            message: 'PUT /v1/files requires base64 content',
          });
          return;
        }
        payloadBytes = Buffer.from(body.base64, 'base64');
        if ('expectedVersion' in body) {
          expectedVersionOpt = { expectedVersion: body.expectedVersion ?? null };
        }
      }
      await mkdir(dirname(resolved), { recursive: true });
      const receipt = await files.write(localUri, payloadBytes, expectedVersionOpt);
      const match = /^pulse-remote:\/\/\/([^/]+)\/(.+)$/.exec(remoteUri);
      if (match && onFileChanged) onFileChanged(match[1], remoteUri, match[2], receipt.version);
      sendJson(res, 200, { ok: true, uri: remoteUri, version: receipt.version, path: resolved });
      return;
    }

    if (req.method === 'DELETE') {
      const expectedVersion = url.searchParams.get('expectedVersion') ?? undefined;
      await files.remove(localUri, expectedVersion ? { expectedVersion } : undefined);
      // An empty version tells subscribers the file is gone.
      const match = /^pulse-remote:\/\/\/([^/]+)\/(.+)$/.exec(remoteUri);
      if (match && onFileChanged) onFileChanged(match[1], remoteUri, match[2], '');
      sendJson(res, 200, { ok: true });
      return;
    }

    sendJson(res, 405, {
      ok: false,
      code: 'invalid_argument',
      message: `Unsupported method: ${req.method}`,
    });
  } catch (error) {
    sendStorageError(res, error);
  }
}

interface ChangeSubscriber {
  res: ServerResponse;
  scopeId?: string;
}

/**
 * Polls SQLite's bounded change-log (also woken immediately on local RPC mutations)
 * and fans out `StorageChange` events over SSE so both daemon commits and external
 * `canvas-cli` writes reach desktop clients in near real time.
 */
export class ChangeBroadcaster {
  private readonly subscribers = new Set<ChangeSubscriber>();
  private cursor: string | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;

  constructor(
    private readonly storage: PulseStorage,
    private readonly pollIntervalMs = 500,
  ) {}

  async start(): Promise<void> {
    this.cursor = await this.storage.changes.latestCursor();
    this.timer = setInterval(() => {
      void this.poll();
    }, this.pollIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    for (const sub of this.subscribers) {
      try {
        sub.res.end();
      } catch {
        /* ignore */
      }
    }
    this.subscribers.clear();
  }

  wake(): void {
    void this.poll();
  }

  emitCustom(scopeId: string, payload: Record<string, unknown>): void {
    const frame = `data: ${JSON.stringify(payload)}\n\n`;
    for (const sub of this.subscribers) {
      if (sub.scopeId && sub.scopeId !== scopeId) continue;
      if (!writeSseFrame(sub.res, frame)) this.subscribers.delete(sub);
    }
  }

  countSubscribers(scopeId?: string): number {
    if (!scopeId) return this.subscribers.size;
    let count = 0;
    for (const sub of this.subscribers) {
      if (!sub.scopeId || sub.scopeId === scopeId) count += 1;
    }
    return count;
  }

  async subscribe(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const scopeId = url.searchParams.get('scopeId') || undefined;
    const requestedCursor = url.searchParams.get('cursor') || undefined;

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');

    let closed = false;
    const subscriber: ChangeSubscriber = { res, scopeId };
    let keepalive: ReturnType<typeof setInterval> | null = null;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (keepalive) clearInterval(keepalive);
      keepalive = null;
      this.subscribers.delete(subscriber);
    };
    req.on('close', cleanup);

    if (this.subscribers.size === 0) {
      try {
        this.cursor = await this.storage.changes.latestCursor();
      } catch {
        /* ignore */
      }
    }

    if (requestedCursor) {
      try {
        let cursor: string | undefined = requestedCursor;
        while (cursor !== undefined && !closed) {
          const page = await this.storage.changes.read({ cursor, limit: 200 });
          for (const item of page.items) {
            if (closed) break;
            if (!scopeId || item.scopeId === scopeId) {
              res.write(`data: ${JSON.stringify(item)}\n\n`);
            }
          }
          cursor = page.nextCursor;
        }
      } catch {
        // Cursor expired or invalid: notify client to resync while continuing live stream.
        if (!closed) {
          writeSseFrame(res, `event: reset\ndata: ${JSON.stringify({ reason: 'cursor_expired' })}\n\n`);
        }
      }
    }

    if (closed || res.destroyed || res.writableEnded) {
      cleanup();
      return;
    }

    this.subscribers.add(subscriber);

    keepalive = setInterval(() => {
      if (closed || res.destroyed || res.writableEnded || !writeSseFrame(res, ': ping\n\n')) {
        cleanup();
      }
    }, 20_000);
    keepalive.unref();
  }

  private async poll(): Promise<void> {
    if (this.polling || this.subscribers.size === 0 || this.cursor === null) return;
    this.polling = true;
    try {
      let cursor: string | undefined = this.cursor;
      const changes: StorageChange[] = [];
      while (cursor !== undefined) {
        const page = await this.storage.changes.read({ cursor, limit: 200 });
        if (!page.items.length) break;
        changes.push(...page.items);
        this.cursor = page.items[page.items.length - 1].cursor;
        cursor = page.nextCursor;
      }
      for (const change of changes) {
        const frame = `data: ${JSON.stringify(change)}\n\n`;
        for (const sub of this.subscribers) {
          if (sub.scopeId && sub.scopeId !== change.scopeId) continue;
          if (!writeSseFrame(sub.res, frame)) this.subscribers.delete(sub);
        }
      }
    } catch {
      // If the cursor expired while idle, reset to latest and notify live subscribers.
      try {
        this.cursor = await this.storage.changes.latestCursor();
      } catch {
        /* ignore */
      }
      const resetFrame = `event: reset\ndata: ${JSON.stringify({ reason: 'cursor_expired' })}\n\n`;
      for (const sub of this.subscribers) {
        if (!writeSseFrame(sub.res, resetFrame)) this.subscribers.delete(sub);
      }
    } finally {
      this.polling = false;
    }
  }
}
