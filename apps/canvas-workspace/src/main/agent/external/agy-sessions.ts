/**
 * Main-process IPC for AGY session capture (Plan A on-disk baseline diff +
 * Plan B env-gated SessionStart hook). Proxies to the remote VPS / local-host
 * daemon when the workspace is bound to a remote runtime.
 *
 * Channels:
 * - `agy-sessions:prepare`
 * - `agy-sessions:find-by-token`
 * - `agy-sessions:detect-new`
 */
import { ipcMain } from 'electron';
import {
  detectNewAgySession,
  ensureAgySessionCaptureHook,
  findAgySessionByToken,
  readAgySessionBaseline,
} from '@pulse-coder/canvas-agent-tools/agy-sessions';
import { resolveRemoteWorkspaceTarget, type ResolvedRemoteTarget } from '../../remote/client';
import { getRunningLocalHostTarget } from '../../remote/local-host';
import { resolveRemoteSpawnCwd } from '../../remote/runtime-client';

async function resolveRemoteTarget(
  workspaceId?: string,
): Promise<ResolvedRemoteTarget | null> {
  if (!workspaceId) return null;
  const configured = await resolveRemoteWorkspaceTarget(workspaceId, 'runtime').catch(() => null);
  if (configured) return configured;
  const local = await getRunningLocalHostTarget().catch(() => null);
  if (!local) return null;
  return {
    workspaceId,
    remoteWorkspaceId: workspaceId,
    endpoint: local.endpoint,
    token: local.token,
  };
}

async function postRemoteAgySessions<T>(
  target: ResolvedRemoteTarget,
  path: string,
  body: Record<string, unknown>,
): Promise<T> {
  const res = await fetch(`${target.endpoint}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${target.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as T & { ok?: boolean; error?: string };
  if (!res.ok && json.ok === undefined) {
    return { ok: false, error: json.error || `Remote AGY sessions request failed (${res.status})` } as T;
  }
  return json;
}

export const setupAgySessionsIpc = () => {
  ipcMain.handle(
    'agy-sessions:prepare',
    async (_event, payload: { cwd?: string; workspaceId?: string } | undefined) => {
      try {
        const remote = await resolveRemoteTarget(payload?.workspaceId);
        if (remote) {
          const remoteCwd = resolveRemoteSpawnCwd(payload?.cwd, remote.cwd);
          return await postRemoteAgySessions(remote, '/v1/agy-sessions/prepare', {
            ...(remoteCwd ? { cwd: remoteCwd } : {}),
          });
        }
        const [hook, baseline] = await Promise.all([
          ensureAgySessionCaptureHook(),
          readAgySessionBaseline(payload?.cwd),
        ]);
        return { ok: true, baseline, hook };
      } catch (error) {
        return { ok: false, error: String(error) };
      }
    },
  );

  ipcMain.handle(
    'agy-sessions:find-by-token',
    async (
      _event,
      payload: { token?: string; consume?: boolean; workspaceId?: string } | undefined,
    ) => {
      try {
        if (!payload?.token) return { ok: false, error: 'missing token' };
        const remote = await resolveRemoteTarget(payload.workspaceId);
        if (remote) {
          return await postRemoteAgySessions(remote, '/v1/agy-sessions/find-by-token', {
            token: payload.token,
            ...(payload.consume !== undefined ? { consume: payload.consume } : {}),
          });
        }
        const result = await findAgySessionByToken({
          token: payload.token,
          consume: payload.consume,
        });
        return { ok: true, ...result };
      } catch (error) {
        return { ok: false, error: String(error) };
      }
    },
  );

  ipcMain.handle(
    'agy-sessions:detect-new',
    async (
      _event,
      payload:
        | {
            baselineIds?: string[];
            baselineLastConversationId?: string;
            launchStartedAtMs?: number;
            cwd?: string;
            workspaceId?: string;
          }
        | undefined,
    ) => {
      try {
        if (!Array.isArray(payload?.baselineIds) || !Number.isFinite(payload.launchStartedAtMs)) {
          return { ok: false, error: 'missing baselineIds or launchStartedAtMs' };
        }
        const remote = await resolveRemoteTarget(payload.workspaceId);
        if (remote) {
          const remoteCwd = resolveRemoteSpawnCwd(payload.cwd, remote.cwd);
          return await postRemoteAgySessions(remote, '/v1/agy-sessions/detect-new', {
            baselineIds: payload.baselineIds,
            ...(payload.baselineLastConversationId
              ? { baselineLastConversationId: payload.baselineLastConversationId }
              : {}),
            launchStartedAtMs: payload.launchStartedAtMs,
            ...(remoteCwd ? { cwd: remoteCwd } : {}),
          });
        }
        const result = await detectNewAgySession({
          baselineIds: payload.baselineIds,
          baselineLastConversationId: payload.baselineLastConversationId,
          launchStartedAtMs: payload.launchStartedAtMs as number,
          cwd: payload.cwd,
        });
        return { ok: true, ...result };
      } catch (error) {
        return { ok: false, error: String(error) };
      }
    },
  );
};
