import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  listMcpAppEntrypoints,
  listMcpAppEntrypointsOfKind,
  MCP_APP_SANDBOX_HTML,
  resolveMcpAppSandboxCsp,
  type McpAppEntrypointKind,
} from '@pulse-coder/canvas-agent-tools/mcp-apps';
import { Engine } from 'pulse-coder-engine';
import { createMcpPlugin, type MCPAppsManager } from 'pulse-coder-engine/built-in';
import { readJsonBody, sendJson } from './auth.js';
import { resolveVpsMcpConfigPaths } from './agent-web-tools.js';
import type { WorkspaceDirRegistry } from './agent-workdir.js';
import {
  canUseGlobalChat,
  canUseRuntime,
  GLOBAL_CHAT_SCOPE_ID,
  isSafeWorkspaceId,
  type AuthPrincipal,
} from './shares.js';

const MCP_TOOL_TIMEOUT_MS = 30_000;

function validMcpName(value: string | undefined): value is string {
  return Boolean(value && value.length <= 128 && !/[\u0000-\u001f\u007f]/.test(value));
}

/**
 * Public (unauthenticated) sandbox HTML route replacing Electron's
 * `pulse-mcp-app://sandbox/index.html` custom protocol in Web/H5 mode.
 * Contains zero user data; app HTML is pushed over `postMessage` into a nested
 * opaque-origin iframe (`sandbox="allow-scripts allow-forms"`).
 */
export function handleMcpAppSandboxRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): boolean {
  if (req.method !== 'GET' || url.pathname !== '/v1/mcp-app-sandbox') {
    return false;
  }
  const csp = resolveMcpAppSandboxCsp(url.searchParams.get('csp'));
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': csp,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(MCP_APP_SANDBOX_HTML);
  return true;
}

export interface VpsMcpAppsHandler {
  handleRequest: (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    principal: AuthPrincipal,
  ) => Promise<boolean>;
  close: () => Promise<void>;
}

interface CachedMcpEngine {
  engine: Engine;
  manager: MCPAppsManager;
}

export function createVpsMcpAppsHandler(options: {
  dataDir: string;
  workDir: string;
  workspaceDirs: WorkspaceDirRegistry;
}): VpsMcpAppsHandler {
  const { dataDir, workDir, workspaceDirs } = options;
  const cache = new Map<string, Promise<CachedMcpEngine | null>>();

  const resolveScopeWorkspace = (principal: AuthPrincipal, rawWs?: string): string | null => {
    const candidate = rawWs?.trim() || '';
    if (principal.kind === 'share') {
      if (candidate === GLOBAL_CHAT_SCOPE_ID && canUseGlobalChat(principal)) {
        return GLOBAL_CHAT_SCOPE_ID;
      }
      const tokenWs = principal.share.workspaceId;
      if (candidate && candidate !== tokenWs) return null;
      return isSafeWorkspaceId(tokenWs) ? tokenWs : null;
    }
    if (!candidate) return GLOBAL_CHAT_SCOPE_ID;
    if (candidate === GLOBAL_CHAT_SCOPE_ID || isSafeWorkspaceId(candidate)) return candidate;
    return null;
  };

  const getMcpEngine = async (
    principal: AuthPrincipal,
    workspaceId: string,
  ): Promise<CachedMcpEngine | null> => {
    const runDir =
      workspaceId === GLOBAL_CHAT_SCOPE_ID
        ? workDir
        : await workspaceDirs.resolve(workspaceId, undefined, principal);
    const configPaths = resolveVpsMcpConfigPaths({
      dataDir,
      workDir: runDir,
      workspaceId,
      isAdmin: principal.kind === 'admin',
      shareRole: principal.kind === 'share' ? principal.share.role : undefined,
    });
    if (configPaths.length === 0) return null;
    const key = JSON.stringify(configPaths);
    let pending = cache.get(key);
    if (!pending) {
      pending = (async () => {
        const engine = new Engine({
          disableBuiltInPlugins: true,
          builtInTools: {},
          enginePlugins: {
            plugins: [createMcpPlugin({ configPaths })],
            scan: false,
          },
        });
        await engine.initialize();
        const manager = engine.getService?.<MCPAppsManager>('mcp:__apps__');
        if (!manager) {
          await engine.dispose().catch(() => {});
          return null;
        }
        return { engine, manager };
      })().catch((err) => {
        cache.delete(key);
        throw err;
      });
      cache.set(key, pending);
    }
    return pending;
  };

  const executeRegisteredTool = async (
    engine: Engine,
    manager: MCPAppsManager,
    registeredName: string,
    args: unknown,
  ): Promise<unknown> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MCP_TOOL_TIMEOUT_MS);
    const toolCallId = `mcp-app:${randomUUID()}`;
    const session = await engine.createToolSession(
      { messages: [] },
      { runContext: { executionMode: 'auto', caller: 'mcp-app' } },
    );
    try {
      const result = await session.executeRegisteredTool(registeredName, args ?? {}, {
        toolCallId,
        abortSignal: controller.signal,
      });
      return manager.getToolResult(toolCallId) ?? result;
    } finally {
      clearTimeout(timer);
      await session.dispose();
    }
  };

  return {
    handleRequest: async (req, res, url, principal) => {
      if (!url.pathname.startsWith('/v1/mcp-apps/')) return false;

      try {
        if (req.method === 'GET' && url.pathname === '/v1/mcp-apps/entrypoints') {
          const wsId = resolveScopeWorkspace(principal, url.searchParams.get('workspaceId') ?? undefined);
          if (!wsId) {
            sendJson(res, 403, { ok: false, code: 'forbidden', error: 'Invalid or forbidden workspaceId' });
            return true;
          }
          const loaded = await getMcpEngine(principal, wsId);
          if (!loaded) {
            sendJson(res, 200, { ok: true, value: [] });
            return true;
          }
          const apps = loaded.manager.listToolApps();
          const kind = url.searchParams.get('kind') as McpAppEntrypointKind | null;
          const listings =
            kind === 'node' || kind === 'global' || kind === 'thread'
              ? listMcpAppEntrypointsOfKind(apps, kind)
              : listMcpAppEntrypoints(apps);
          sendJson(res, 200, { ok: true, value: listings });
          return true;
        }

        if (req.method === 'POST' && url.pathname === '/v1/mcp-apps/open-entrypoint') {
          if (!canUseRuntime(principal)) {
            sendJson(res, 403, { ok: false, code: 'forbidden', error: 'Collaborator or admin role required' });
            return true;
          }
          const body = await readJsonBody<{ workspaceId?: string; serverName?: string; toolName?: string }>(req);
          const wsId = resolveScopeWorkspace(principal, body.workspaceId);
          if (!wsId) {
            sendJson(res, 403, { ok: false, code: 'forbidden', error: 'Invalid or forbidden workspaceId' });
            return true;
          }
          const serverName = body.serverName?.trim();
          const toolName = body.toolName?.trim();
          if (!validMcpName(serverName) || !validMcpName(toolName)) {
            sendJson(res, 400, { ok: false, error: 'valid serverName and toolName are required' });
            return true;
          }
          const loaded = await getMcpEngine(principal, wsId);
          const registeredName = loaded?.manager.getRegisteredToolName(serverName, toolName);
          const app = registeredName ? loaded?.manager.getToolApp(registeredName) : undefined;
          if (!loaded || !registeredName || !app || listMcpAppEntrypoints([app]).length === 0) {
            sendJson(res, 404, { ok: false, error: 'MCP App entrypoint is not available' });
            return true;
          }
          const value = await executeRegisteredTool(loaded.engine, loaded.manager, registeredName, {});
          sendJson(res, 200, { ok: true, value });
          return true;
        }

        if (req.method === 'GET' && url.pathname === '/v1/mcp-apps/resources') {
          const wsId = resolveScopeWorkspace(principal, url.searchParams.get('workspaceId') ?? undefined);
          if (!wsId) {
            sendJson(res, 403, { ok: false, code: 'forbidden', error: 'Invalid or forbidden workspaceId' });
            return true;
          }
          const serverName = url.searchParams.get('serverName')?.trim();
          const cursor = url.searchParams.get('cursor')?.trim() || undefined;
          if (!validMcpName(serverName)) {
            sendJson(res, 400, { ok: false, error: 'valid serverName is required' });
            return true;
          }
          const loaded = await getMcpEngine(principal, wsId);
          if (!loaded) {
            sendJson(res, 200, { ok: true, value: { resources: [] } });
            return true;
          }
          const value = await loaded.manager.listResources(serverName, cursor);
          sendJson(res, 200, { ok: true, value });
          return true;
        }

        if (req.method === 'POST' && url.pathname === '/v1/mcp-apps/resource') {
          const body = await readJsonBody<{ workspaceId?: string; serverName?: string; uri?: string }>(req);
          const wsId = resolveScopeWorkspace(principal, body.workspaceId);
          if (!wsId) {
            sendJson(res, 403, { ok: false, code: 'forbidden', error: 'Invalid or forbidden workspaceId' });
            return true;
          }
          const serverName = body.serverName?.trim();
          const uri = body.uri?.trim();
          if (!validMcpName(serverName) || !uri || uri.length > 4_096) {
            sendJson(res, 400, { ok: false, error: 'valid serverName and uri are required' });
            return true;
          }
          const loaded = await getMcpEngine(principal, wsId);
          if (!loaded) {
            sendJson(res, 404, { ok: false, error: 'No MCP servers configured for this workspace' });
            return true;
          }
          const value = await loaded.manager.readResource(serverName, uri);
          sendJson(res, 200, { ok: true, value });
          return true;
        }

        if (req.method === 'POST' && url.pathname === '/v1/mcp-apps/call-tool') {
          if (!canUseRuntime(principal)) {
            sendJson(res, 403, { ok: false, code: 'forbidden', error: 'Collaborator or admin role required' });
            return true;
          }
          const body = await readJsonBody<{
            workspaceId?: string;
            serverName?: string;
            toolName?: string;
            args?: unknown;
          }>(req);
          const wsId = resolveScopeWorkspace(principal, body.workspaceId);
          if (!wsId) {
            sendJson(res, 403, { ok: false, code: 'forbidden', error: 'Invalid or forbidden workspaceId' });
            return true;
          }
          const serverName = body.serverName?.trim();
          const toolName = body.toolName?.trim();
          if (!validMcpName(serverName) || !validMcpName(toolName)) {
            sendJson(res, 400, { ok: false, error: 'valid serverName and toolName are required' });
            return true;
          }
          const loaded = await getMcpEngine(principal, wsId);
          const registeredName = loaded?.manager.getRegisteredToolName(serverName, toolName);
          if (!loaded || !registeredName) {
            sendJson(res, 404, { ok: false, error: `MCP tool not found: ${serverName}/${toolName}` });
            return true;
          }
          const value = await executeRegisteredTool(
            loaded.engine,
            loaded.manager,
            registeredName,
            body.args,
          );
          sendJson(res, 200, { ok: true, value });
          return true;
        }

        return false;
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    },

    close: async () => {
      const entries = [...cache.values()];
      cache.clear();
      await Promise.allSettled(
        entries.map(async (p) => {
          const item = await p.catch(() => null);
          await item?.engine.dispose().catch(() => {});
        }),
      );
    },
  };
}
