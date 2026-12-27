import { createCanvasCompatibilityStore, type LegacyCanvas } from '@pulse-coder/storage/canvas';
import {
  createRemoteWorkspaceFiles,
  openRemoteStorage,
  subscribeRemoteChanges,
} from '@pulse-coder/storage/remote';
import type { CanvasSaveData, CanvasSummary } from '../../../../shared/canvas';
import type { CanvasWorkspaceApi } from '../../../../shared/api/workspace-api';
import { createWebRemoteVpsApi } from './chatRoomClient';
import {
  buildCanvasSummary,
  extractConversationMessages,
  fetchBatchCanvasSummaries,
  normalizeCanvasData,
  toRemoteFileUri,
  uploadRemoteBinaryFile,
} from './remotePaths';
import type { WebHostAuthSession } from './types';
import { webModelStatus } from './modelSettings';
import { createWebAgentRuntime } from './clients/webAgentClient';
import { createNoopNamespace } from './clients/noopNamespace';
import { createWebArtifactsClient } from './clients/webArtifactsClient';
import { reportRemoteConnectionState } from './mobile/remoteConnectionState';
import { createWebMcpAppsClient } from './clients/webMcpAppsClient';
import { createWebReferencesClient } from './clients/webReferencesClient';
import { createWebRolesAndSessionsClients } from './clients/webRolesAndCodexClient';
import { createWebDaemonAdminApis } from './clients/webDaemonAdminApi';
import { createWebPtyClient } from './webPtyClient';
import { createWebSessionClient } from './clients/webSessionClient';
import { createWebVpsFsHandlers } from './clients/webVpsFsClient';
import {
  createWebWorkspaceList,
  listDaemonWorkspaces,
  persistDaemonWorkspaceNames,
} from './webWorkspaceList';
import { setWebFileUrlResolver } from '../../utils/fileUrl';
import { isMobileWebViewport } from '../../shared/canvasMotion';
import type { MobileApi } from './mobile/workspaceSwitch';

const MANIFEST_ID = '__workspaces__';

type ExternalUpdateEvent = Parameters<Parameters<CanvasWorkspaceApi['store']['onExternalUpdate']>[0]>[0];

export function createWebWorkspaceApi(session: WebHostAuthSession): MobileApi {
  const remoteOptions = {
    endpoint: session.endpoint,
    token: session.token,
    ...(session.generation ? { knownGeneration: session.generation } : {}),
  };
  let storagePromise: ReturnType<typeof openRemoteStorage> | null = null;
  const getStorage = () => {
    if (!storagePromise) {
      storagePromise = openRemoteStorage(remoteOptions).catch((err) => {
        storagePromise = null;
        throw err;
      });
    }
    return storagePromise;
  };
  const getCanvasStore = async () => createCanvasCompatibilityStore((await getStorage()).canvas);
  let recentPreview: { id: string; data: CanvasSaveData | null; expiresAt: number } | null = null;
  const inflightPreviews = new Map<string, Promise<CanvasSaveData | null>>();
  const previewWorkspace = (id: string) => {
    const existing = inflightPreviews.get(id);
    if (existing) return existing;
    const req = (async () => {
      const data = normalizeCanvasData((await (await getCanvasStore()).readCanvas(id)) as CanvasSaveData | null);
      recentPreview = { id, data, expiresAt: Date.now() + 2_000 };
      return data;
    })().finally(() => {
      if (inflightPreviews.get(id) === req) inflightPreviews.delete(id);
    });
    inflightPreviews.set(id, req);
    return req;
  };
  const consumeRecentPreview = (id: string): { hit: boolean; data: CanvasSaveData | null } => {
    if (recentPreview && recentPreview.id === id && recentPreview.expiresAt > Date.now()) {
      const data = recentPreview.data;
      recentPreview = null;
      return { hit: true, data };
    }
    return { hit: false, data: null };
  };
  const remoteFiles = createRemoteWorkspaceFiles(remoteOptions);
  let activeStream: { workspaceId: string; stop: () => void } | null = null;
  let handleMultiplexedSse: ((payload: Record<string, unknown>) => boolean) | null = null;
  const remoteVps = createWebRemoteVpsApi(session, {
    isMultiplexed: (wsId) => Boolean(session.multiplexedEvents && activeStream?.workspaceId === wsId),
    onBind: (handler) => { handleMultiplexedSse = handler; },
  });

  const externalListeners = new Set<(event: ExternalUpdateEvent) => void>();
  const fileChangeListeners = new Set<(filePath: string, content: string) => void>();

  const emitExternalUpdate = (event: ExternalUpdateEvent) => {
    for (const listener of externalListeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors.
      }
    }
  };

  function ensureCanvasStream(workspaceId: string): void {
    if (isMobileWebViewport() && currentWorkspaceId && currentWorkspaceId !== workspaceId) return;
    if (!workspaceId || workspaceId === MANIFEST_ID || activeStream?.workspaceId === workspaceId) return;
    // Keep at most one active canvas SSE stream to avoid exhausting HTTP/1.1's 6-connection browser cap.
    activeStream?.stop();
    const stop = subscribeRemoteChanges(
      {
        ...remoteOptions,
        scopeId: workspaceId,
        onConnect: () => reportRemoteConnectionState('canvas-sse', 'connected'),
      },
      (change) => {
        reportRemoteConnectionState('canvas-sse', 'connected');
        if (handleMultiplexedSse?.(change as unknown as Record<string, unknown>)) return;
        if (webArtifacts.handleSseEvent(change)) return;
        const fileEv = change as unknown as { domain?: string; uri?: string };
        if (fileEv.domain === 'file' && fileEv.uri) {
          for (const listener of fileChangeListeners) {
            try { listener(fileEv.uri, ''); } catch { /* isolate */ }
          }
          return;
        }
        if (change.domain !== 'canvas' || !change.scopeId) return;
        emitExternalUpdate({
          workspaceId: change.scopeId,
          nodeIds: [...change.changedIds],
          edgeIds: [...change.changedIds],
          kind: change.kind === 'removed' ? 'delete' : 'update',
          revision: change.revision,
          source: 'remote-vps',
        });
      },
      (err) => {
        const status = (err as { status?: number } | undefined)?.status;
        reportRemoteConnectionState('canvas-sse', status === 401 ? 'auth-expired' : 'reconnecting');
      },
    );
    activeStream = { workspaceId, stop };
  }

  const workspaceList = createWebWorkspaceList(
    session,
    () => listDaemonWorkspaces(getStorage, session),
    (entries, folders) => persistDaemonWorkspaceNames(getStorage, entries, folders),
  );

  let currentWorkspaceId: string | undefined = session.workspaceId || workspaceList.initialActiveId();

  const store: CanvasWorkspaceApi['store'] = {
    list: async () => {
      try {
        return { ok: true, ids: await workspaceList.list() };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    load: async (id) => {
      try {
        if (id === MANIFEST_ID) {
          const { workspaces, folders, activeId } = await workspaceList.manifest();
          if (activeId !== 'default') currentWorkspaceId = activeId;
          return {
            ok: true,
            data: { workspaces, folders: folders ?? [], activeId } as unknown as CanvasSaveData,
          };
        }
        // Reads (previews, references) never switch sign-ins. Only selecting the
        // workspace in the list does, through the manifest save below.
        if (workspaceList.otherSignIn(id)) {
          return { ok: false, error: 'This workspace uses another sign-in. Open it from the workspace list.' };
        }
        if (!isMobileWebViewport()) currentWorkspaceId = id;
        ensureCanvasStream(id);
        const cached = consumeRecentPreview(id);
        const data = cached.hit ? cached.data : await previewWorkspace(id);
        return { ok: true, data };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    save: async (id, data) => {
      if (id === MANIFEST_ID) {
        const result = workspaceList.saveManifest(data as Parameters<typeof workspaceList.saveManifest>[0]);
        if (result.activeId) currentWorkspaceId = result.activeId;
        if (result.activeId && isMobileWebViewport()) ensureCanvasStream(result.activeId);
        return { ok: true };
      }
      if (session.role === 'viewer') {
        const legacy = data as LegacyCanvas;
        return {
          ok: true,
          revision: legacy?.revision ?? 0,
          storageGeneration: legacy?.storageGeneration ?? '',
        };
      }
      try {
        ensureCanvasStream(id);
        const canvasStore = await getCanvasStore();
        const receipt = await canvasStore.writeCanvas(id, data as LegacyCanvas, { allowEmpty: true });
        return { ok: true, ...receipt };
      } catch (err) {
        const code =
          err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
            ? (err as { code: string }).code
            : 'storage_unavailable';
        const latest =
          code === 'revision_conflict'
            ? ((await getCanvasStore()
                .then((s) => s.readCanvas(id))
                .catch(() => null)) as CanvasSaveData | null)
            : undefined;
        return {
          ok: false,
          code,
          error: err instanceof Error ? err.message : String(err),
          ...(latest !== undefined ? { data: latest } : {}),
        };
      }
    },
    summaries: async (ids) => {
      const batched = await fetchBatchCanvasSummaries<CanvasSummary>(session.endpoint, session.token, ids);
      if (batched) return { ok: true, summaries: batched };
      const summaries: Record<string, CanvasSummary | null> = {};
      const canvasStore = await getCanvasStore().catch(() => null);
      await Promise.all(ids.map(async (id) => {
        try {
          const legacy = canvasStore ? await canvasStore.readCanvas(id) : null;
          summaries[id] = legacy ? buildCanvasSummary(Array.isArray(legacy.nodes) ? legacy.nodes : []) : null;
        } catch {
          summaries[id] = null;
        }
      }));
      return { ok: true, summaries };
    },
    delete: async () => ({ ok: false, error: 'Deleting workspaces is disabled in Web mode.' }),
    restoreDeleted: async () => ({ ok: false, error: 'Restoring workspaces is disabled in Web mode.' }),
    getDir: async (id) => ({ ok: true, dir: `vps://${id}` }),
    exportWorkspace: async () => ({ ok: false, canceled: true }),
    importWorkspace: async () => ({ ok: false, canceled: true }),
    importWorkspaceFromPath: async () => ({ ok: false, error: 'Not available in Web mode.' }),
    listPollutedWorkspaces: async () => ({ ok: true, polluted: [] }),
    watchWorkspace: async (workspaceId) => {
      ensureCanvasStream(workspaceId);
      return { ok: true };
    },
    onExternalUpdate: (callback) => {
      externalListeners.add(callback);
      return () => {
        externalListeners.delete(callback);
      };
    },
    onFlushBeforeQuit: () => () => {},
    flushedBeforeQuit: () => {},
    consumeUnsavedQuit: async () => ({ ok: true, pending: false }),
    onMigrationProgress: () => () => {},
  };

  setWebFileUrlResolver((filePath: string) => {
    const uri = toRemoteFileUri(filePath, currentWorkspaceId, session.workspaceId);
    if (!uri) return filePath;
    const qs = new URLSearchParams({ uri, raw: '1', token: session.token });
    return `${session.endpoint}/v1/files?${qs.toString()}`;
  });

  const emitFileChanged = (filePath: string, content: string) => {
    for (const listener of fileChangeListeners) {
      try {
        listener(filePath, content);
      } catch {
        // Ignore subscriber errors.
      }
    }
  };

  const file = createNoopNamespace<CanvasWorkspaceApi['file']>({
    ...createWebVpsFsHandlers(session, emitFileChanged),
    onChanged: (cb) => { fileChangeListeners.add(cb); return () => { fileChangeListeners.delete(cb); }; },
    read: async (filePath) => {
      const uri = toRemoteFileUri(filePath, currentWorkspaceId, session.workspaceId);
      if (!uri) {
        return { ok: false, error: `ENOENT: file is outside remote workspace, open '${filePath}'` };
      }
      try {
        const result = await remoteFiles.readText(uri);
        if (!result) return { ok: false, error: `ENOENT: no such file or directory, open '${filePath}'` };
        return { ok: true, content: result.content, version: result.version };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    write: async (filePath, content, expectedVersion) => {
      if (session.role === 'viewer') {
        return { ok: false, error: 'Read-only viewer role cannot modify files.' };
      }
      const uri = toRemoteFileUri(filePath, currentWorkspaceId, session.workspaceId);
      if (!uri) {
        return { ok: false, error: 'File is outside the shared remote workspace.' };
      }
      try {
        const receipt = await remoteFiles.write(
          uri,
          content,
          expectedVersion ? { expectedVersion } : undefined,
        );
        return { ok: true, version: receipt.version };
      } catch (err) {
        const code =
          err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
            ? (err as { code: string }).code
            : undefined;
        const conflict = code === 'file_write_conflict' || code === 'revision_conflict';
        return {
          ok: false,
          ...(conflict ? { conflict: true } : {}),
          ...(code ? { code } : {}),
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
    saveImage: async (canvasId, base64, ext) => {
      if (session.role === 'viewer') {
        return { ok: false, error: 'Read-only viewer role cannot upload images.' };
      }
      const targetWs = session.workspaceId || (canvasId && !canvasId.startsWith('__') ? canvasId : currentWorkspaceId);
      if (!targetWs) {
        return { ok: false, error: 'No active workspace selected for image upload.' };
      }
      const cleanExt = (ext || 'png').toLowerCase().replace(/[^a-z0-9]/g, '') || 'png';
      const safeExt = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'svg', 'bmp'].includes(cleanExt)
        ? cleanExt
        : 'png';
      const uri = `pulse-remote:///${targetWs}/assets/img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${safeExt}`;
      const uploaded = await uploadRemoteBinaryFile(session.endpoint, session.token, uri, base64);
      return uploaded.ok ? { ok: true, filePath: uri } : uploaded;
    },
    stageDroppedFile: async (canvasId, payload) => {
      if (session.role === 'viewer') {
        return { ok: false, error: 'Read-only viewer role cannot upload files.' };
      }
      const targetWs = session.workspaceId || (canvasId && !canvasId.startsWith('__') ? canvasId : currentWorkspaceId);
      if (!targetWs) {
        return { ok: false, error: 'No active workspace selected for file upload.' };
      }
      if (!payload.base64) {
        return { ok: false, error: 'Missing file content to upload.' };
      }
      const safeName = (payload.fileName || 'dropped-file')
        .replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_')
        .replace(/^\.+/, '')
        .trim()
        .slice(0, 160) || 'dropped-file';
      const uri = `pulse-remote:///${targetWs}/uploads/${Date.now()}-${safeName}`;
      const uploaded = await uploadRemoteBinaryFile(session.endpoint, session.token, uri, payload.base64);
      return uploaded.ok
        ? { ok: true, filePath: uploaded.path || uri, fileName: safeName, remote: true }
        : uploaded;
    },
    deleteSavedImage: async (canvasId, filePath) => {
      if (session.role === 'viewer') {
        return { ok: false, error: 'Read-only viewer role cannot delete images.' };
      }
      const uri = toRemoteFileUri(
        filePath,
        canvasId && !canvasId.startsWith('__') ? canvasId : currentWorkspaceId,
        session.workspaceId,
      );
      if (!uri) return { ok: false, error: 'Image is outside the accessible workspace.' };
      try {
        const res = await fetch(`${session.endpoint}/v1/files?uri=${encodeURIComponent(uri)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${session.token}` },
        });
        return { ok: res.ok };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    getImagePreview: async (filePath) => ({
      ok: true,
      preview: {
        path: filePath,
        generated: false,
        width: 0,
        height: 0,
        originalWidth: 0,
        originalHeight: 0,
      },
    }),
  });

  (globalThis as Record<string, unknown>).__pulseMcpAppSandboxUrlResolver__ = (csp: string) =>
    `${session.endpoint}/v1/mcp-app-sandbox?csp=${encodeURIComponent(csp)}`;

  const agent = createNoopNamespace<CanvasWorkspaceApi['agent']>({
    mcpApps: createWebMcpAppsClient(session, () => currentWorkspaceId),
    getStatus: async () => ({ ok: true, active: false, messageCount: 0 }),
    ...createWebSessionClient(
      session,
      getStorage,
      () => currentWorkspaceId,
      async () => (await workspaceList.manifest()).workspaces,
    ),
    ...createWebAgentRuntime(session, () => currentWorkspaceId, async (workspaceId, sessionId) => {
      const conv = await (await getStorage()).conversations.read(workspaceId, sessionId).catch(() => null);
      return conv ? extractConversationMessages(conv as unknown as { messages?: unknown[] }) : [];
    }),
    warmScope: () => {},
    activate: async () => ({ ok: true }),
    deactivate: async () => ({ ok: true }),
  });

  const shell = createNoopNamespace<CanvasWorkspaceApi['shell']>({
    openExternal: async (url) => {
      if (typeof window !== 'undefined' && /^https?:\/\//i.test(url)) {
        window.open(url, '_blank', 'noopener,noreferrer');
        return { ok: true };
      }
      return { ok: false, error: 'Unsupported URL scheme' };
    },
  });

  const daemonAdmin = createWebDaemonAdminApis(session, () => currentWorkspaceId);
  const webArtifacts = createWebArtifactsClient(session, () => currentWorkspaceId);

  return {
    version: session.version ?? 'web',
    previewWorkspace,
    requiresSignIn: (id) => Boolean(workspaceList.otherSignIn(id)),
    runtimeConfig: {
      perfMode: typeof window !== 'undefined' && window.innerWidth <= 768,
      webviewInitialLoadConcurrency: 0,
    },
    appInfo: createNoopNamespace<CanvasWorkspaceApi['appInfo']>(),
    pluginFlags: {},
    pty: createWebPtyClient(session, () => currentWorkspaceId),
    store,
    workspaceNodes: createNoopNamespace<CanvasWorkspaceApi['workspaceNodes']>({
      list: async () => ({ ok: true, nodes: [], tags: [] }),
      tags: async () => ({ ok: true, tags: [] }),
    }),
    file,
    dialog: createNoopNamespace<CanvasWorkspaceApi['dialog']>(),
    skills: createNoopNamespace<CanvasWorkspaceApi['skills']>(),
    canvasSkills: daemonAdmin.canvasSkills,
    canvasMcp: createNoopNamespace<CanvasWorkspaceApi['canvasMcp']>({
      list: async () => ({ ok: true, servers: [] }),
    }),
    canvasPlugins: createNoopNamespace<CanvasWorkspaceApi['canvasPlugins']>({
      list: async () => ({ ok: true, plugins: [] }),
    }),
    experimental: createNoopNamespace<CanvasWorkspaceApi['experimental']>(),
    channelConfig: createNoopNamespace<CanvasWorkspaceApi['channelConfig']>(),
    builtInTools: createNoopNamespace<CanvasWorkspaceApi['builtInTools']>(),
    model: createNoopNamespace<CanvasWorkspaceApi['model']>({ status: async () => webModelStatus() }),
    memoryReport: createNoopNamespace<CanvasWorkspaceApi['memoryReport']>(),
    scheduled: daemonAdmin.scheduled,
    artifactCapabilities: createNoopNamespace<CanvasWorkspaceApi['artifactCapabilities']>(),
    promptProfile: daemonAdmin.promptProfile,
    agent,
    ...createWebRolesAndSessionsClients(session),
    agentTeams: createNoopNamespace<CanvasWorkspaceApi['agentTeams']>(),
    iframe: createNoopNamespace<CanvasWorkspaceApi['iframe']>(),
    llm: createNoopNamespace<CanvasWorkspaceApi['llm']>(),
    artifacts: webArtifacts.artifacts,
    references: createWebReferencesClient(session, () => currentWorkspaceId),
    shell,
    link: createNoopNamespace<CanvasWorkspaceApi['link']>(),
    defaultBrowser: createNoopNamespace<CanvasWorkspaceApi['defaultBrowser']>(),
    web: createNoopNamespace<CanvasWorkspaceApi['web']>(),
    dock: createNoopNamespace<CanvasWorkspaceApi['dock']>(),
    history: createNoopNamespace<CanvasWorkspaceApi['history']>(),
    plugin: createNoopNamespace<CanvasWorkspaceApi['plugin']>(),
    pluginMarket: createNoopNamespace<CanvasWorkspaceApi['pluginMarket']>(),
    telemetry: createNoopNamespace<CanvasWorkspaceApi['telemetry']>({
      track: async () => undefined,
    }),
    remoteVps,
  };
}
