import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  createAgentRolesStore,
  type AgentRoleSaveInput,
} from '@pulse-coder/canvas-agent-tools/agent-roles';
import {
  findCodexThreadByMarker,
  readCodexSessionIndex,
} from '@pulse-coder/canvas-agent-tools/codex-sessions';
import { join } from 'node:path';
import { readJsonBody, sendJson } from './auth.js';
import { canUseRuntime, type AuthPrincipal } from './shares.js';

/**
 * HTTP routes for Agent Roles (`/v1/agent-roles*`) and Codex Sessions
 * (`/v1/codex-sessions*`) backed by `@pulse-coder/canvas-agent-tools`.
 */
export function createRolesAndCodexHandler(dataDir: string): {
  handleRequest: (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    principal: AuthPrincipal,
  ) => Promise<boolean>;
} {
  const rolesStore = createAgentRolesStore({
    getFilePath: () => process.env.PULSE_CANVAS_AGENT_ROLES?.trim() || join(dataDir, 'roles.json'),
  });

  return {
    handleRequest: async (req, res, url, principal) => {
      if (url.pathname === '/v1/agent-roles/settings') {
        try {
          if (req.method === 'GET') {
            sendJson(res, 200, { ok: true, settings: await rolesStore.getSettings() });
            return true;
          }
          if (req.method === 'PUT') {
            if (principal.kind !== 'admin') {
              sendJson(res, 403, { ok: false, code: 'forbidden', error: 'Admin token required' });
              return true;
            }
            const body = await readJsonBody<unknown>(req);
            const settings = await rolesStore.saveSettings(body);
            sendJson(res, 200, { ok: true, settings });
            return true;
          }
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
          return true;
        }
      }

      if (url.pathname === '/v1/agent-roles') {
        try {
          if (req.method === 'GET') {
            sendJson(res, 200, { ok: true, roles: await rolesStore.list() });
            return true;
          }
          if (req.method === 'POST') {
            if (principal.kind !== 'admin') {
              sendJson(res, 403, { ok: false, code: 'forbidden', error: 'Admin token required' });
              return true;
            }
            const body = await readJsonBody<AgentRoleSaveInput>(req);
            const role = await rolesStore.save(body);
            sendJson(res, 200, { ok: true, role });
            return true;
          }
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
          return true;
        }
      }

      const roleDelMatch = /^\/v1\/agent-roles\/([^/]+)$/.exec(url.pathname);
      if (req.method === 'DELETE' && roleDelMatch) {
        if (principal.kind !== 'admin') {
          sendJson(res, 403, { ok: false, code: 'forbidden', error: 'Admin token required' });
          return true;
        }
        try {
          const id = decodeURIComponent(roleDelMatch[1]);
          const removed = await rolesStore.delete(id);
          sendJson(res, 200, { ok: true, removed });
          return true;
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
          return true;
        }
      }

      if (req.method === 'GET' && url.pathname === '/v1/codex-sessions') {
        if (!canUseRuntime(principal)) {
          sendJson(res, 403, { ok: false, code: 'forbidden', error: 'Collaborator or admin role required' });
          return true;
        }
        try {
          const updatedAfter = url.searchParams.get('updatedAfter') ?? undefined;
          const sessions = await readCodexSessionIndex(updatedAfter);
          sendJson(res, 200, { ok: true, sessions });
          return true;
        } catch (err) {
          sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
          return true;
        }
      }

      if (req.method === 'POST' && url.pathname === '/v1/codex-sessions/find-by-marker') {
        if (!canUseRuntime(principal)) {
          sendJson(res, 403, { ok: false, code: 'forbidden', error: 'Collaborator or admin role required' });
          return true;
        }
        try {
          const body = await readJsonBody<{ marker?: string; updatedAfterMs?: number; cwd?: string }>(req);
          if (!body.marker) {
            sendJson(res, 400, { ok: false, error: 'marker is required' });
            return true;
          }
          const result = await findCodexThreadByMarker({
            marker: body.marker,
            updatedAfterMs: body.updatedAfterMs,
            cwd: body.cwd,
          });
          sendJson(res, 200, { ok: true, ...result });
          return true;
        } catch (err) {
          sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
          return true;
        }
      }

      return false;
    },
  };
}
