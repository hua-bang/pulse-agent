import { execFile } from 'node:child_process';
import { mkdir, readdir, readFile, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { createArtifactStore } from '@pulse-coder/storage/artifacts';
import { createLocalWorkspaceFiles } from '@pulse-coder/storage/local-workspace-files';
import { createReferenceStore } from '@pulse-coder/storage/references';
import { openSqliteStorage, type SqliteStorage } from '@pulse-coder/storage/sqlite';
import { handleArtifactRequest } from './artifacts-http.js';
import { isPathWithin, readJsonBody, sendJson } from './auth.js';
import { CapabilityRelay, type RelayResponsePayload } from './capability-relay.js';
import { ChatRoomHub, handleChatRoomRequest } from './chat-room.js';
import { handleExecJsonl } from './exec-jsonl.js';
import { handleFsBrowseRequest } from './fs-browse.js';
import { createVpsMcpAppsHandler, handleMcpAppSandboxRequest } from './mcp-apps-http.js';
import { handleNodesRequest } from './nodes-registry.js';
import { PairingStore } from './pairing.js';
import { PresenceHub, type PresenceViewport } from './presence.js';
import { PtyHub, type PtySpawner } from './pty-hub.js';
import { handleReferencesRequest } from './references-http.js';
import { createRolesAndCodexHandler } from './roles-and-codex-http.js';
import {
  canUseRuntime,
  canWriteWorkspace,
  isSafeWorkspaceId,
  isValidShareRole,
  resolvePrincipalName,
  scopeClientId,
  ShareTokenStore,
  type AuthPrincipal,
} from './shares.js';
import { createVpsAgentController } from './agent-loop.js';
import { WorkspaceDirRegistry } from './agent-workdir.js';
import { handleStaticWebRequest } from './static-web.js';
import { ChangeBroadcaster, handleFileRequest, handleStorageRpc } from './storage-rpc.js';
import { WebMountStore } from './web-mounts.js';
import { handleToolExecRequest } from './tools-rpc.js';
import {
  mergeWorkspaceManifestSnapshot,
  readDiskWorkspaceManifest,
} from './workspace-manifest.js';
import { rejectUpgrade } from './ws-frame.js';

const execFileAsync = promisify(execFile);

export interface VpsDaemonOptions {
  host?: string;
  port?: number;
  token: string;
  dataDir: string;
  workDir?: string;
  /** Optional directory of prebuilt Pulse Canvas Web/H5 static assets to serve at `/`. */
  webDir?: string;
  /** Optional allowed CORS origins (e.g. `['https://app.example.com']` or `['*']`) for standalone hosted Web/H5 frontends. */
  corsOrigins?: string[];
  pollIntervalMs?: number;
  ptySpawner?: PtySpawner;
  writeRuntimeDescriptor?: boolean;
  bundleHash?: string;
}

export interface RunningVpsDaemon {
  readonly server: Server;
  readonly storage: SqliteStorage;
  readonly ptyHub: PtyHub;
  readonly url: string;
  readonly port: number;
  close(): Promise<void>;
}

const DAEMON_VERSION = '0.2.0';
const DATABASE_FILE = '__storage__.sqlite';

function logShareAudit(principal: AuthPrincipal, action: string, detail?: string): void {
  if (principal.kind !== 'share') return;
  const suffix = detail ? ` ${detail}` : '';
  console.log(
    `[vps-audit] shareId=${principal.share.id} role=${principal.share.role} workspaceId=${principal.share.workspaceId} action=${action}${suffix}`,
  );
}

let cachedTailscale: { value: string | null; checkedAt: number } | null = null;

async function detectTailscaleUrl(): Promise<string | null> {
  const now = Date.now();
  if (cachedTailscale && now - cachedTailscale.checkedAt < 60_000) {
    return cachedTailscale.value;
  }
  try {
    const { stdout } = await execFileAsync('tailscale', ['status', '--json'], { timeout: 1_500 });
    const parsed = JSON.parse(stdout) as { Self?: { DNSName?: string; Online?: boolean } };
    const dnsName = parsed.Self?.DNSName?.trim().replace(/\.$/, '');
    const url = dnsName ? `https://${dnsName}` : null;
    cachedTailscale = { value: url, checkedAt: now };
    return url;
  } catch {
    cachedTailscale = { value: null, checkedAt: now };
    return null;
  }
}

/**
 * Start a lightweight VPS daemon exposing `@pulse-coder/storage`, `WorkspaceFiles`,
 * SSE change streaming, persistent PTY sessions, streaming JSONL CLI execution,
 * and scoped workspace share tokens.
 */
export async function startVpsDaemon(options: VpsDaemonOptions): Promise<RunningVpsDaemon> {
  if (!options.token.trim()) {
    throw new Error('PULSE_VPS_TOKEN is required to start vps-daemon.');
  }
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 4770;
  const dataDir = resolve(options.dataDir);
  const workDir = resolve(options.workDir ?? dataDir);
  const webDir = options.webDir?.trim() ? resolve(options.webDir) : null;
  const allowedCorsOrigins = new Set(
    (options.corsOrigins ?? []).map((origin) => origin.trim()).filter(Boolean),
  );
  const bundleHash =
    options.bundleHash?.trim() ||
    process.env.PULSE_VPS_BUNDLE_HASH?.trim() ||
    (await readFile(join(process.cwd(), 'bundle.sha'), 'utf8').catch(() => '')).trim() ||
    undefined;

  await mkdir(dataDir, { recursive: true });
  await mkdir(workDir, { recursive: true });

  const nativeBinding = process.env.PULSE_SQLITE_NATIVE_BINDING?.trim() || undefined;
  const storage = await openSqliteStorage({
    path: join(dataDir, DATABASE_FILE),
    ...(nativeBinding ? { nativeBinding } : {}),
  });
  // Ensure canvas and conversations domains are marked active so local canvas-cli
  // running on the same VPS can interoperate with this database directly.
  const states = await storage.localActivation.read();
  for (const domain of ['canvas', 'conversations'] as const) {
    if (!states.some((s) => s.domain === domain && s.state === 'active')) {
      await storage.localActivation.begin(domain);
      await storage.localActivation.complete(domain);
    }
  }

  const shareStore = new ShareTokenStore(dataDir);
  await shareStore.load();
  const webMountStore = new WebMountStore(dataDir);
  await webMountStore.load();

  const files = createLocalWorkspaceFiles();
  const broadcaster = new ChangeBroadcaster(storage, options.pollIntervalMs ?? 1_500);
  await broadcaster.start();
  const artifactStore = createArtifactStore({
    rootDir: dataDir,
    onChange: (event) => {
      broadcaster.emitCustom(event.workspaceId, {
        domain: 'artifact',
        workspaceId: event.workspaceId,
        artifactId: event.artifactId,
        kind: event.kind,
      });
    },
  });
  const referenceStore = createReferenceStore({ rootDir: dataDir });
  // Terminals and agent runs share one record of each workspace's folder,
  // derived from the same effective __workspaces__ manifest served to clients.
  const workspaceDirs = new WorkspaceDirRegistry(dataDir, workDir);
  const [sqliteManifest, diskManifest] = await Promise.all([
    storage.canvas.read('__workspaces__').catch(() => null),
    readDiskWorkspaceManifest(dataDir, options.token),
  ]);
  const effectiveManifest = mergeWorkspaceManifestSnapshot(sqliteManifest, diskManifest);
  const effectiveWorkspaces = Array.isArray(effectiveManifest?.metadata?.workspaces)
    ? (effectiveManifest.metadata.workspaces as Array<{ id?: unknown; rootFolder?: unknown }>)
    : [];
  if (effectiveWorkspaces.length > 0) {
    const adminPrincipal: AuthPrincipal = { kind: 'admin' };
    for (const entry of effectiveWorkspaces) {
      const id = typeof entry?.id === 'string' ? entry.id.trim() : '';
      const rootFolder = typeof entry?.rootFolder === 'string' ? entry.rootFolder.trim() : '';
      if (id && rootFolder) {
        await workspaceDirs.resolve(id, rootFolder, adminPrincipal).catch(() => undefined);
      }
    }
  }
  const ptyHub = new PtyHub(workDir, options.ptySpawner, dataDir, workspaceDirs);
  const capabilityRelay = new CapabilityRelay();
  const pairingStore = new PairingStore();
  const presenceHub = new PresenceHub();
  const chatRoomHub = new ChatRoomHub();
  const agentController = createVpsAgentController({
    storage,
    files,
    dataDir,
    workDir,
    workspaceDirs,
    ptyHub,
    chatRoomHub,
    capabilityRelay,
    authenticateToken: (tok) => shareStore.authenticateToken(tok, options.token),
    onMutation: () => broadcaster.wake(),
  });
  const mcpAppsHandler = createVpsMcpAppsHandler({ dataDir, workDir, workspaceDirs });
  const rolesAndCodexHandler = createRolesAndCodexHandler(dataDir);

  const activeShareClosers = new Map<string, Set<() => void>>();
  const trackShareStream = (
    principal: AuthPrincipal,
    closeFn: () => void,
    onCloseSource: { once(ev: 'close', fn: () => void): unknown },
  ): void => {
    if (principal.kind !== 'share') return;
    const shareId = principal.share.id;
    let set = activeShareClosers.get(shareId);
    if (!set) {
      set = new Set();
      activeShareClosers.set(shareId, set);
    }
    set.add(closeFn);
    onCloseSource.once('close', () => {
      set?.delete(closeFn);
      if (set && set.size === 0) activeShareClosers.delete(shareId);
    });
  };
  const disconnectShareStreams = (shareId: string): void => {
    const set = activeShareClosers.get(shareId);
    if (!set) return;
    activeShareClosers.delete(shareId);
    for (const fn of [...set]) {
      try {
        fn();
      } catch {
        /* ignore */
      }
    }
  };
  const resolveEffectiveWorkDir = async (principal: AuthPrincipal): Promise<string> =>
    principal.kind === 'share'
      ? await workspaceDirs.resolve(principal.share.workspaceId, undefined, principal)
      : workDir;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? `${host}:${port}`}`);

    const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    const corsRestricted = allowedCorsOrigins.size > 0;
    const corsAllowed =
      Boolean(origin) && (!corsRestricted || allowedCorsOrigins.has('*') || allowedCorsOrigins.has(origin));
    if (corsAllowed) {
      res.setHeader(
        'Access-Control-Allow-Origin',
        !corsRestricted || allowedCorsOrigins.has('*') ? '*' : origin,
      );
      res.setHeader('Vary', 'Origin, Access-Control-Request-Private-Network');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept');
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
      res.setHeader('Access-Control-Max-Age', '600');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === 'GET' && url.pathname === '/health') {
      sendJson(res, 200, {
        ok: true,
        version: DAEMON_VERSION,
        ...(bundleHash ? { bundleHash } : {}),
        ...(webDir ? { webUi: true } : {}),
      });
      return;
    }

    if (handleMcpAppSandboxRequest(req, res, url)) {
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/pairing/exchange') {
      try {
        const body = await readJsonBody<{ code?: string; clientLabel?: string }>(req);
        const code = typeof body.code === 'string' ? body.code : '';
        const clientLabel = typeof body.clientLabel === 'string' ? body.clientLabel : undefined;
        const remoteIp = req.socket.remoteAddress ?? 'unknown';
        const exchanged = pairingStore.exchange(code, remoteIp, clientLabel);
        if (!exchanged.ok) {
          sendJson(res, exchanged.code === 'rate_limited' ? 429 : 401, {
            ok: false,
            code: exchanged.code,
            message: exchanged.message,
          });
          return;
        }
        const tailscaleUrl = await detectTailscaleUrl();
        sendJson(res, 200, {
          ok: true,
          token: options.token,
          role: 'admin',
          consumedAt: exchanged.consumedAt,
          ...(tailscaleUrl ? { tailscaleUrl } : {}),
        });
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          code: 'invalid_argument',
          message: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (webDir && (await handleStaticWebRequest(req, res, url, webDir))) {
      return;
    }

    const queryToken =
      req.method === 'GET' && url.pathname === '/v1/files' && url.searchParams.get('raw') === '1'
        ? url.searchParams.get('token')?.trim() ?? ''
        : '';
    const principal =
      shareStore.authenticate(req, options.token) ??
      (queryToken ? shareStore.authenticateToken(queryToken, options.token) : null);
    if (!principal) {
      sendJson(res, 401, {
        ok: false,
        code: 'unauthorized',
        message: 'Invalid or missing Bearer token',
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/meta') {
      const tailscaleUrl = principal.kind === 'admin' ? await detectTailscaleUrl() : null;
      const metaWorkspaceId =
        principal.kind === 'share'
          ? principal.share.workspaceId
          : url.searchParams.get('workspaceId')?.trim() || undefined;
      const presenceCount = metaWorkspaceId
        ? presenceHub.list(metaWorkspaceId).length
        : presenceHub.countAll();
      const subscriberCount = broadcaster.countSubscribers(metaWorkspaceId);
      const onlineClients = presenceCount > 0 ? presenceCount : (subscriberCount > 0 ? 1 : 0);
      sendJson(res, 200, {
        ok: true,
        generation: storage.generation,
        version: DAEMON_VERSION,
        ...(bundleHash ? { bundleHash } : {}),
        ...(tailscaleUrl ? { tailscaleUrl } : {}),
        onlineClients,
        role: principal.kind === 'admin' ? 'admin' : principal.share.role,
        ...(principal.kind === 'share' ? { workspaceId: principal.share.workspaceId } : {}),
        ...(principal.kind === 'share' && principal.share.label ? { shareLabel: principal.share.label } : {}),
        capabilities: [
          'storage-rpc',
          'workspace-files',
          'sse-events',
          'pty',
          'exec-jsonl',
          'fs-list-dirs',
          'shares',
          'pairing',
          'tools-exec',
          'tools-exec-stream',
          'capability-relay',
          'presence',
          'chat-room',
          'agent-loop',
          'scheduled',
          'nodes',
        ],
      });
      return;
    }

    if (url.pathname === '/v1/pairing/create' || url.pathname === '/v1/pairing/status') {
      if (principal.kind !== 'admin') {
        sendJson(res, 403, {
          ok: false,
          code: 'forbidden',
          message: 'Admin token required for pairing management',
        });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/pairing/create') {
        try {
          const body = await readJsonBody<{ ttlMs?: number }>(req).catch(() => ({} as { ttlMs?: number }));
          const created = pairingStore.create({ ttlMs: body.ttlMs });
          sendJson(res, 200, { ok: true, ...created });
        } catch (err) {
          sendJson(res, 400, {
            ok: false,
            code: 'invalid_argument',
            message: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/pairing/status') {
        const code = url.searchParams.get('code') ?? '';
        sendJson(res, 200, { ok: true, ...pairingStore.getStatus(code) });
        return;
      }
    }

    if (await handleNodesRequest(req, res, url, principal, options.dataDir)) {
      return;
    }

    if (url.pathname.startsWith('/v1/agent/') || url.pathname.startsWith('/v1/scheduled/')) {
      if (await agentController.handleRequest(req, res, url, principal)) {
        return;
      }
    }

    if (url.pathname === '/v1/chat-room/events') {
      trackShareStream(principal, () => { try { res.end(); } catch { /* ignore */ } }, req);
    }
    if (await handleChatRoomRequest(req, res, url, principal, chatRoomHub, storage)) {
      return;
    }

    if (url.pathname === '/v1/presence' || url.pathname.startsWith('/v1/presence/')) {
      const tokenWs = principal.kind === 'share' ? principal.share.workspaceId : '';
      const queryWs = url.searchParams.get('workspaceId')?.trim() || '';
      if (req.method === 'GET' && url.pathname === '/v1/presence') {
        const wsId = tokenWs || queryWs;
        if (!isSafeWorkspaceId(wsId) || (tokenWs && queryWs && queryWs !== tokenWs)) {
          sendJson(res, 400, { ok: false, code: 'invalid_argument', message: 'valid workspaceId is required' });
          return;
        }
        sendJson(res, 200, { ok: true, peers: presenceHub.list(wsId) });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/presence') {
        try {
          const body = await readJsonBody<{
            workspaceId?: string;
            clientId?: string;
            name?: string;
            activeNodeId?: string | null;
            viewport?: PresenceViewport | null;
            chatStream?: { conversationId?: string; text?: string } | null;
          }>(req);
          const bodyWs = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : '';
          const wsId = tokenWs || bodyWs;
          const clientId = typeof body.clientId === 'string' ? body.clientId.trim().slice(0, 64) : '';
          if (!isSafeWorkspaceId(wsId) || (tokenWs && bodyWs && bodyWs !== tokenWs) || !clientId) {
            sendJson(res, 400, { ok: false, code: 'invalid_argument', message: 'valid workspaceId and clientId are required' });
            return;
          }
          const rawName = typeof body.name === 'string' ? body.name : undefined;
          const activeNodeId = typeof body.activeNodeId === 'string' && body.activeNodeId.trim()
            ? body.activeNodeId.trim().slice(0, 128)
            : undefined;
          const vp = body.viewport;
          const viewport =
            vp && typeof vp.x === 'number' && typeof vp.y === 'number' && typeof vp.scale === 'number'
              && Number.isFinite(vp.x) && Number.isFinite(vp.y) && Number.isFinite(vp.scale)
              ? { x: vp.x, y: vp.y, scale: vp.scale }
              : undefined;
          const cs = body.chatStream;
          const chatStream =
            cs && typeof cs.conversationId === 'string' && cs.conversationId.trim() && typeof cs.text === 'string'
              ? { conversationId: cs.conversationId.trim().slice(0, 128), text: cs.text.slice(0, 4000) }
              : undefined;
          const peers = presenceHub.upsert(wsId, {
            clientId: scopeClientId(principal, clientId),
            name: resolvePrincipalName(principal, rawName),
            role: principal.kind === 'admin' ? 'admin' : principal.share.role,
            activeNodeId,
            viewport,
            chatStream,
          });
          sendJson(res, 200, { ok: true, peers });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
      if (req.method === 'DELETE' && url.pathname.startsWith('/v1/presence/')) {
        const wsId = tokenWs || queryWs;
        const rawClientId = decodeURIComponent(url.pathname.slice('/v1/presence/'.length)).trim();
        if (!isSafeWorkspaceId(wsId) || (tokenWs && queryWs && queryWs !== tokenWs) || !rawClientId) {
          sendJson(res, 400, { ok: false, code: 'invalid_argument', message: 'valid workspaceId and clientId are required' });
          return;
        }
        presenceHub.remove(wsId, scopeClientId(principal, rawClientId));
        sendJson(res, 200, { ok: true });
        return;
      }
    }

    if (url.pathname === '/v1/shares' || url.pathname.startsWith('/v1/shares/')) {
      if (principal.kind !== 'admin') {
        sendJson(res, 403, { ok: false, code: 'forbidden', message: 'Admin token required for share management' });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/shares') {
        const wsId = url.searchParams.get('workspaceId')?.trim() || undefined;
        sendJson(res, 200, { ok: true, shares: shareStore.list(wsId) });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/shares') {
        try {
          const body = await readJsonBody<{
            workspaceId?: string;
            role?: string;
            label?: string;
            expiresInHours?: number;
          }>(req);
          if (!isSafeWorkspaceId(body.workspaceId) || !isValidShareRole(body.role)) {
            sendJson(res, 400, { ok: false, code: 'invalid_argument', message: 'valid workspaceId and role are required' });
            return;
          }
          const share = await shareStore.create({
            workspaceId: body.workspaceId,
            role: body.role,
            label: body.label,
            expiresInHours: body.expiresInHours,
          });
          sendJson(res, 200, { ok: true, share });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
      if (req.method === 'DELETE' && url.pathname.startsWith('/v1/shares/')) {
        const shareId = decodeURIComponent(url.pathname.slice('/v1/shares/'.length));
        const revoked = await shareStore.revoke(shareId);
        if (revoked) disconnectShareStreams(shareId);
        sendJson(res, 200, { ok: true, revoked });
        return;
      }
    }

    if (url.pathname === '/v1/web-mounts' || url.pathname.startsWith('/v1/web-mounts/')) {
      if (principal.kind !== 'admin') {
        sendJson(res, 403, { ok: false, code: 'forbidden', message: 'Admin token required for web mounts' });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/web-mounts') {
        sendJson(res, 200, { ok: true, mounts: await webMountStore.load() });
        return;
      }
      if (req.method === 'PUT' && url.pathname === '/v1/web-mounts') {
        const body = await readJsonBody<{ mounts?: unknown[] }>(req);
        if (!Array.isArray(body.mounts)) {
          sendJson(res, 400, { ok: false, code: 'invalid_argument', message: 'mounts array is required' });
          return;
        }
        const mounts = await webMountStore.replaceAll(body.mounts);
        sendJson(res, 200, { ok: true, mounts });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/web-mounts') {
        const body = await readJsonBody<{ mount?: unknown }>(req);
        const mounts = await webMountStore.upsert(body.mount ?? body);
        if (!mounts) {
          sendJson(res, 400, { ok: false, code: 'invalid_argument', message: 'valid workspaceId, endpoint, and token are required' });
          return;
        }
        sendJson(res, 200, { ok: true, mounts });
        return;
      }
      if (req.method === 'DELETE' && url.pathname.startsWith('/v1/web-mounts/')) {
        const wsId = decodeURIComponent(url.pathname.slice('/v1/web-mounts/'.length));
        const mounts = await webMountStore.remove(wsId);
        sendJson(res, 200, { ok: true, mounts });
        return;
      }
    }

    if (req.method === 'POST' && url.pathname === '/v1/storage/rpc') {
      await handleStorageRpc(
        req,
        res,
        storage,
        principal,
        () => broadcaster.wake(),
        async (entries) => {
          for (const entry of entries) {
            if (entry.rootFolder) {
              await workspaceDirs.resolve(entry.id, entry.rootFolder, principal);
            }
          }
        },
        dataDir,
        options.token,
      );
      return;
    }

    if (url.pathname === '/v1/files') {
      await handleFileRequest(req, res, url, dataDir, files, principal, (scopeId, uri, relPath, version) => {
        broadcaster.emitCustom(scopeId, { domain: 'file', scopeId, uri, relPath, version });
      });
      return;
    }

    if (await handleArtifactRequest(req, res, url, principal, artifactStore)) {
      return;
    }

    if (await handleReferencesRequest(req, res, url, principal, referenceStore)) {
      return;
    }

    if (await mcpAppsHandler.handleRequest(req, res, url, principal)) {
      return;
    }

    if (await rolesAndCodexHandler.handleRequest(req, res, url, principal)) {
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/events') {
      if (principal.kind === 'share') {
        url.searchParams.set('scopeId', principal.share.workspaceId);
      }
      trackShareStream(principal, () => { try { res.end(); } catch { /* ignore */ } }, req);
      await broadcaster.subscribe(req, res, url);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/fs/list-dirs') {
      if (!canUseRuntime(principal)) {
        sendJson(res, 403, { ok: false, code: 'forbidden', message: 'Collaborator or admin role required to browse remote directories' });
        return;
      }
      try {
        const home = homedir();
        const effectiveWorkDir = await resolveEffectiveWorkDir(principal);
        const rawPath = url.searchParams.get('path')?.trim() || '';
        const showHidden = url.searchParams.get('showHidden') === '1';
        const expanded = !rawPath || rawPath === '~'
          ? effectiveWorkDir || home
          : rawPath.startsWith('~/')
            ? join(principal.kind === 'share' ? effectiveWorkDir : home, rawPath.slice(2))
            : rawPath;
        const targetDir = resolve(expanded);
        if (principal.kind === 'share') {
          const [realWorkDir, realTargetDir] = await Promise.all([
            realpath(effectiveWorkDir).catch(() => effectiveWorkDir),
            realpath(targetDir).catch(() => targetDir),
          ]);
          if (
            !isPathWithin(effectiveWorkDir, targetDir) ||
            !isPathWithin(realWorkDir, realTargetDir) ||
            targetDir.split(/[\\/]/).some((s) => s === '.pulse-coder' || s === '.ssh' || s === '.gnupg' || s === '.aws')
          ) {
            sendJson(res, 403, {
              ok: false,
              code: 'forbidden',
              message: 'Share token cannot browse directories outside workDir',
            });
            return;
          }
        }
        const dirents = await readdir(targetDir, { withFileTypes: true });
        const entries: Array<{ name: string; path: string; hidden: boolean }> = [];
        for (const dirent of dirents) {
          const hidden = dirent.name.startsWith('.');
          if (!showHidden && hidden) continue;
          const entryPath = join(targetDir, dirent.name);
          let isDir = dirent.isDirectory();
          if (!isDir && dirent.isSymbolicLink()) {
            try {
              const info = await stat(entryPath);
              isDir = info.isDirectory();
            } catch {
              isDir = false;
            }
          }
          if (isDir) {
            entries.push({ name: dirent.name, path: entryPath, hidden });
          }
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        const parentDir = dirname(targetDir);
        const allowParent = parentDir !== targetDir && (principal.kind === 'admin' || isPathWithin(effectiveWorkDir, parentDir));
        sendJson(res, 200, {
          ok: true,
          path: targetDir,
          parent: allowParent ? parentDir : null,
          home: principal.kind === 'share' ? effectiveWorkDir : home,
          entries,
        });
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (url.pathname.startsWith('/v1/fs/')) {
      const effectiveWorkDir = await resolveEffectiveWorkDir(principal);
      if (await handleFsBrowseRequest(req, res, url, principal, effectiveWorkDir)) {
        return;
      }
    }

    if (url.pathname === '/v1/workspace-doc') {
      const effectiveWorkDir = await resolveEffectiveWorkDir(principal);
      if (req.method === 'GET') {
        const rawDir = url.searchParams.get('cwd')?.trim() || url.searchParams.get('workDir')?.trim() || '';
        const dir = resolve(rawDir || effectiveWorkDir);
        if (principal.kind === 'share') {
          const [realWorkDir, realDir] = await Promise.all([
            realpath(effectiveWorkDir).catch(() => effectiveWorkDir),
            realpath(dir).catch(() => dir),
          ]);
          if (!isPathWithin(effectiveWorkDir, dir) || !isPathWithin(realWorkDir, realDir)) {
            sendJson(res, 403, { ok: false, code: 'forbidden', message: 'Share token cannot read workspace doc outside workDir' });
            return;
          }
        }
        const docPath = join(dir, 'pulse-workspace.md');
        try {
          const content = await readFile(docPath, 'utf8');
          sendJson(res, 200, { ok: true, exists: true, content, path: docPath });
        } catch (err) {
          const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
          if (code === 'ENOENT') {
            sendJson(res, 200, { ok: true, exists: false, content: null, path: docPath });
          } else {
            sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
          }
        }
        return;
      }
      if (req.method === 'PUT') {
        if (!canWriteWorkspace(principal)) {
          sendJson(res, 403, { ok: false, code: 'forbidden', message: 'Editor or collaborator role required to edit pulse-workspace.md' });
          return;
        }
        try {
          const body = await readJsonBody<{ cwd?: string; content?: string }>(req);
          if (typeof body.content !== 'string') {
            sendJson(res, 400, { ok: false, error: 'Missing content string' });
            return;
          }
          const dir = resolve(body.cwd?.trim() || effectiveWorkDir);
          if (principal.kind === 'share') {
            const [realWorkDir, realDir] = await Promise.all([
              realpath(effectiveWorkDir).catch(() => effectiveWorkDir),
              realpath(dir).catch(() => dir),
            ]);
            if (!isPathWithin(effectiveWorkDir, dir) || !isPathWithin(realWorkDir, realDir)) {
              sendJson(res, 403, { ok: false, code: 'forbidden', message: 'Share token cannot write workspace doc outside workDir' });
              return;
            }
          }
          await mkdir(dir, { recursive: true });
          const docPath = join(dir, 'pulse-workspace.md');
          await writeFile(docPath, body.content, 'utf8');
          sendJson(res, 200, { ok: true, path: docPath });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
    }

    if (req.method === 'POST' && url.pathname === '/v1/exec-jsonl') {
      if (!canUseRuntime(principal)) {
        sendJson(res, 403, { ok: false, code: 'forbidden', message: 'Collaborator or admin role required to execute remote commands' });
        return;
      }
      logShareAudit(principal, 'exec-jsonl');
      const effectiveWorkDir = await resolveEffectiveWorkDir(principal);
      await handleExecJsonl(req, res, effectiveWorkDir);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/tools/exec') {
      logShareAudit(principal, 'tools-exec');
      const effectiveWorkDir = await resolveEffectiveWorkDir(principal);
      await handleToolExecRequest(req, res, principal, readJsonBody, sendJson, effectiveWorkDir);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/runtime/relay/events') {
      if (principal.kind !== 'admin') {
        sendJson(res, 403, { ok: false, code: 'forbidden', message: 'Admin role required for capability relay' });
        return;
      }
      const scopedWorkspaceId = url.searchParams.get('workspaceId')?.trim() || '';
      if (!scopedWorkspaceId) {
        sendJson(res, 400, { ok: false, code: 'invalid_request', message: 'workspaceId is required' });
        return;
      }
      capabilityRelay.subscribe(req, res, scopedWorkspaceId);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/runtime/relay/respond') {
      if (!canUseRuntime(principal)) {
        sendJson(res, 403, { ok: false, code: 'forbidden', message: 'Collaborator or admin role required for capability relay' });
        return;
      }
      const body = (await readJsonBody(req)) as Record<string, unknown>;
      const id = typeof body.id === 'string' ? body.id : '';
      const payload: RelayResponsePayload = {
        ok: body.ok === true,
        ...(body.value !== undefined ? { value: body.value } : {}),
        ...(body.error && typeof body.error === 'object' ? { error: body.error as RelayResponsePayload['error'] } : {}),
      };
      capabilityRelay.respond(id, payload);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/runtime/capabilities/list') {
      if (principal.kind !== 'admin') {
        sendJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'Admin token required' } });
        return;
      }
      const body = (await readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
      const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : undefined;
      const result = await capabilityRelay.listCapabilities(workspaceId);
      sendJson(res, result.ok ? 200 : 503, result);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/runtime/capabilities/call') {
      if (principal.kind !== 'admin') {
        sendJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'Admin token required' } });
        return;
      }
      const body = (await readJsonBody(req)) as Record<string, unknown>;
      const result = await capabilityRelay.callCapability({
        workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : '',
        name: typeof body.name === 'string' ? body.name : '',
        input: body.input,
      });
      sendJson(res, 200, result);
      return;
    }

    if (url.pathname.startsWith('/v1/pty/') || url.pathname === '/v1/runtime/check-command') {
      if (!canUseRuntime(principal)) {
        sendJson(res, 403, { ok: false, code: 'forbidden', message: 'Collaborator or admin role required to access remote terminals' });
        return;
      }
      if (req.method !== 'GET' && (url.pathname.endsWith('/spawn') || url.pathname.endsWith('/kill') || url.pathname === '/v1/pty/worker-resume')) {
        logShareAudit(principal, 'pty', `${req.method} ${url.pathname}`);
      }
      if (req.method === 'POST' && url.pathname === '/v1/pty/worker-resume') {
        const body = (await readJsonBody(req)) as Record<string, unknown> | null;
        const { resumeVpsWorkerSession } = await import('./agent-worker-monitor.js');
        const resumeResult = await resumeVpsWorkerSession(
          ptyHub,
          {
            ptySessionId: typeof body?.ptySessionId === 'string' ? body.ptySessionId : '',
            agentType: typeof body?.agentType === 'string' ? body.agentType : '',
            cwd: typeof body?.cwd === 'string' ? body.cwd : undefined,
            workspaceId: typeof body?.workspaceId === 'string' ? body.workspaceId : undefined,
            cliSessionId: typeof body?.cliSessionId === 'string' ? body.cliSessionId : undefined,
            codexSessionMarker: typeof body?.codexSessionMarker === 'string' ? body.codexSessionMarker : undefined,
            dangerousMode: body?.dangerousMode === true,
          },
          workDir,
          principal,
        );
        if (resumeResult.ok && resumeResult.resumed) {
          agentController.retrackWorker(resumeResult.ptySessionId);
        }
        sendJson(res, resumeResult.ok ? 200 : 400, resumeResult);
        return;
      }
      if (await ptyHub.handleHttp(req, res, url, principal)) {
        return;
      }
    }

    sendJson(res, 404, {
      ok: false,
      code: 'not_found',
      message: `Route not found: ${req.method} ${url.pathname}`,
    });
  });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? `${host}:${port}`}`);
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    const corsRestricted = allowedCorsOrigins.size > 0;
    if (origin && corsRestricted && !allowedCorsOrigins.has('*') && !allowedCorsOrigins.has(origin)) {
      rejectUpgrade(socket, 403, 'Origin not allowed');
      return;
    }
    const queryToken = url.searchParams.get('token')?.trim();
    const authReq =
      !req.headers.authorization && queryToken
        ? ({ headers: { authorization: `Bearer ${queryToken}` } } as IncomingMessage)
        : req;
    const principal = shareStore.authenticate(authReq, options.token);
    if (!principal) {
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }
    if (!canUseRuntime(principal)) {
      rejectUpgrade(socket, 403, 'Collaborator or admin role required');
      return;
    }
    if (ptyHub.handleUpgrade(req, socket, head, url, principal)) {
      trackShareStream(principal, () => { try { socket.destroy(); } catch { /* ignore */ } }, socket);
      return;
    }
    rejectUpgrade(socket, 404, 'Not Found');
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const address = server.address();
  const boundPort = typeof address === 'object' && address ? address.port : port;
  const boundUrl = `http://${host}:${boundPort}`;
  const runtimeFile = join(homedir(), '.pulse-coder', 'canvas-runtime', 'canvas-workspace.json');

  if (options.writeRuntimeDescriptor) {
    try {
      await mkdir(dirname(runtimeFile), { recursive: true });
      const runtimeHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
      await writeFile(
        runtimeFile,
        JSON.stringify(
          {
            pid: process.pid,
            baseUrl: `http://${runtimeHost}:${boundPort}/v1/runtime`,
            secret: options.token,
            createdAt: new Date().toISOString(),
          },
          null,
          2,
        ),
        { encoding: 'utf8', mode: 0o600 },
      );
    } catch {
      // Non-fatal: storage and terminal endpoints remain usable even if runtime file cannot be written.
    }
  }

  return {
    server,
    storage,
    ptyHub,
    url: boundUrl,
    port: boundPort,
    async close() {
      broadcaster.stop();
      chatRoomHub.stop();
      agentController.close();
      await mcpAppsHandler.close();
      capabilityRelay.closeAll();
      ptyHub.closeAll();
      if (options.writeRuntimeDescriptor) {
        try {
          const raw = await readFile(runtimeFile, 'utf8');
          const parsed = JSON.parse(raw) as { pid?: number };
          if (parsed.pid === process.pid) {
            await unlink(runtimeFile);
          }
        } catch {
          // Ignore missing or already-replaced runtime descriptor.
        }
      }
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      await storage.close();
    },
  };
}
