import type { WorkerInputIdentity, WorkerInputKind } from '../../shared/api/workspace-api';
import { resolveRemoteWorkspaceTarget, type ResolvedRemoteTarget } from './client';
import { getRunningLocalHostTarget } from './local-host';
import {
  connectRemotePty,
  streamRemotePty,
  type RemotePtyCallbacks,
  type RemotePtyHandle,
} from './runtime-client';

export interface RemotePtyAdapter {
  readonly isRemote: true;
  readonly pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  detach(): void;
  getCwd(): Promise<string | null>;
  onData(listener: (data: string) => void): { dispose(): void };
  onExit(listener: (event: { exitCode: number }) => void): { dispose(): void };
}

async function resolvePtyTarget(
  workspaceId: string,
  capability: 'runtime' | 'any',
  requestedCwd?: string,
): Promise<ResolvedRemoteTarget | null> {
  const configured = await resolveRemoteWorkspaceTarget(workspaceId, capability);
  if (configured) return configured;
  const local = await getRunningLocalHostTarget();
  if (!local) return null;
  return {
    workspaceId,
    remoteWorkspaceId: workspaceId,
    endpoint: local.endpoint,
    token: local.token,
    ...(requestedCwd?.trim() ? { cwd: requestedCwd.trim() } : {}),
  };
}

/**
 * Try to spawn or attach a PTY on the VPS or running local-host daemon bound to `workspaceId`.
 * Returns `null` when the workspace is purely local with no active local-host daemon.
 */
export async function trySpawnRemotePty(payload: {
  id: string;
  cols: number;
  rows: number;
  cwd?: string;
  workspaceId?: string;
  env?: Record<string, string | undefined>;
}): Promise<
  { ok: true; adapter: RemotePtyAdapter; reused: boolean } | { ok: false; error: string } | null
> {
  const { workspaceId } = payload;
  if (!workspaceId) return null;
  const target = await resolvePtyTarget(workspaceId, 'runtime', payload.cwd);
  if (!target) return null;

  const dataListeners = new Set<(data: string) => void>();
  const exitListeners = new Set<(event: { exitCode: number }) => void>();
  const pendingData: string[] = [];
  let pendingExitCode: number | null = null;

  const result = await connectRemotePty(
    target,
    {
      id: payload.id,
      cols: payload.cols,
      rows: payload.rows,
      cwd: payload.cwd,
      env: payload.env,
    },
    {
      onData: (data) => {
        if (dataListeners.size === 0) {
          pendingData.push(data);
          return;
        }
        for (const fn of dataListeners) fn(data);
      },
      onExit: (exitCode) => {
        if (exitListeners.size === 0) {
          pendingExitCode = exitCode;
          return;
        }
        for (const fn of exitListeners) fn({ exitCode });
      },
    },
    () => resolvePtyTarget(workspaceId, 'runtime', payload.cwd),
  );

  if (!result.ok) return result;
  const handle: RemotePtyHandle = result.handle;

  const adapter: RemotePtyAdapter = {
    isRemote: true,
    pid: handle.pid ?? 0,
    write: (data) => handle.write(data),
    resize: (cols, rows) => handle.resize(cols, rows),
    kill: () => handle.kill(),
    detach: () => handle.detach(),
    getCwd: () => handle.getCwd(),
    onData: (listener) => {
      dataListeners.add(listener);
      if (pendingData.length > 0) {
        const buffered = pendingData.splice(0, pendingData.length);
        for (const chunk of buffered) listener(chunk);
      }
      return {
        dispose: () => {
          dataListeners.delete(listener);
        },
      };
    },
    onExit: (listener) => {
      exitListeners.add(listener);
      if (pendingExitCode !== null) {
        const code = pendingExitCode;
        pendingExitCode = null;
        listener({ exitCode: code });
      }
      return {
        dispose: () => {
          exitListeners.delete(listener);
        },
      };
    },
  };

  return { ok: true, adapter, reused: result.reused };
}

/**
 * Query the live cwd of a remote VPS or local-host PTY session even when this desktop client
 * did not spawn it locally (for example, a Coding Agent launched from Web/H5 or another Mac).
 */
export async function tryGetRemotePtyCwd(workspaceId: string, sessionId: string): Promise<string | null> {
  try {
    const target = await resolvePtyTarget(workspaceId, 'any');
    if (!target) return null;
    const res = await fetch(`${target.endpoint}/v1/pty/${encodeURIComponent(sessionId)}/cwd`, {
      headers: { Authorization: `Bearer ${target.token}` },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { ok?: boolean; cwd?: string | null };
    return json.ok && typeof json.cwd === 'string' && json.cwd.trim() ? json.cwd : null;
  } catch {
    return null;
  }
}

export async function tryGetRemotePtyScrollback(
  workspaceId: string,
  sessionId: string,
  maxChars?: number,
): Promise<{ ok: true; text: string } | null> {
  try {
    const target = await resolvePtyTarget(workspaceId, 'any');
    if (!target) return null;
    const qs = maxChars ? `?maxChars=${maxChars}` : '';
    const res = await fetch(`${target.endpoint}/v1/pty/${encodeURIComponent(sessionId)}/scrollback${qs}`, {
      headers: { Authorization: `Bearer ${target.token}` },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { ok?: boolean; text?: string };
    return json.ok && typeof json.text === 'string' ? { ok: true, text: json.text } : null;
  } catch {
    return null;
  }
}

/**
 * Proxy an identified worker follow-up or permission approval to a remote VPS or
 * local-host daemon. Returns `null` when `workspaceId` is purely local.
 */
export async function trySubmitRemoteWorkerInput(
  workspaceId: string,
  sessionId: string,
  data: string,
  worker: WorkerInputIdentity,
  kind?: WorkerInputKind,
): Promise<'accepted' | 'rejected' | 'unknown' | null> {
  const target = await resolvePtyTarget(workspaceId, 'any');
  if (!target) return null;
  try {
    const res = await fetch(`${target.endpoint}/v1/pty/${encodeURIComponent(sessionId)}/write`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${target.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(kind ? { data, worker, kind } : { data, worker }),
      signal: AbortSignal.timeout(8_000),
    });
    if (res.status === 403 || res.status === 404 || res.status === 409) return 'rejected';
    if (!res.ok) return 'unknown';
    const json = (await res.json()) as { ok?: boolean };
    return json.ok === true ? 'accepted' : 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Attach to a remote VPS or local-host worker PTY's SSE output stream without spawning.
 * Returns a detach callback, or `null` when `workspaceId` is purely local.
 */
export async function tryAttachRemoteWorkerPty(
  workspaceId: string,
  sessionId: string,
  callbacks: RemotePtyCallbacks,
): Promise<(() => void) | null> {
  const target = await resolvePtyTarget(workspaceId, 'any');
  if (!target) return null;
  const stream = streamRemotePty(target, sessionId, callbacks, {
    refreshTarget: () => resolvePtyTarget(workspaceId, 'any'),
  });
  return () => stream.detach();
}

/**
 * Stop a remote VPS or local-host worker/PTY session. Returns `null` when purely local.
 */
export async function tryKillRemotePty(
  workspaceId: string,
  sessionId: string,
): Promise<boolean | null> {
  const target = await resolvePtyTarget(workspaceId, 'any');
  if (!target) return null;
  try {
    const res = await fetch(`${target.endpoint}/v1/pty/${encodeURIComponent(sessionId)}/kill`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${target.token}` },
      signal: AbortSignal.timeout(5_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}
