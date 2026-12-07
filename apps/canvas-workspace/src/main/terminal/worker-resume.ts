import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { ipcMain } from 'electron';
import {
  isWorkerAgentType,
  planWorkerLaunchCommand,
} from '@pulse-coder/canvas-agent-tools';
import { findCodexThreadByMarker } from '@pulse-coder/canvas-agent-tools/codex-sessions';
import { hasSession, spawnBackendSession, writeToSession } from './pty-manager';
import { retrackLocalWorkerLifecycle } from '../agent/tools/workers/monitor';

export interface ResumeWorkerRequest {
  ptySessionId: string;
  agentType: string;
  cwd?: string;
  workspaceId?: string;
  cliSessionId?: string;
  codexSessionMarker?: string;
  dangerousMode?: boolean;
}

export type ResumeWorkerResult =
  | { ok: true; ptySessionId: string; alive: true; resumed: boolean; fallbackFresh?: boolean }
  | { ok: false; error: string };

let registered = false;

export async function resumeLocalWorkerSession(
  req: ResumeWorkerRequest,
): Promise<ResumeWorkerResult> {
  const ptySessionId = req.ptySessionId?.trim();
  if (!ptySessionId) return { ok: false, error: 'ptySessionId is required' };

  if (hasSession(ptySessionId)) {
    return { ok: true, ptySessionId, alive: true, resumed: false };
  }

  if (!isWorkerAgentType(req.agentType)) {
    return { ok: false, error: `Unsupported worker agentType: ${String(req.agentType)}` };
  }

  const explicitCwd = req.cwd?.trim();
  const cwd = explicitCwd && existsSync(explicitCwd) ? explicitCwd : homedir();

  let codexSessionId: string | undefined;
  if (req.agentType === 'codex' && req.codexSessionMarker?.trim()) {
    try {
      const found = await findCodexThreadByMarker({
        marker: req.codexSessionMarker.trim(),
        cwd,
      });
      codexSessionId = found.session?.id;
    } catch {
      // Fall back to fresh interactive codex below if sqlite3/index is unavailable.
    }
  }

  let fallbackFresh = false;
  let plan = planWorkerLaunchCommand({
    agentType: req.agentType,
    cliSessionId: req.cliSessionId?.trim() || undefined,
    codexSessionId,
    resume: true,
    dangerousMode: Boolean(req.dangerousMode),
  });

  if ('error' in plan) {
    fallbackFresh = true;
    plan = planWorkerLaunchCommand({
      agentType: req.agentType,
      cliSessionId: req.cliSessionId?.trim() || undefined,
      codexSessionMarker: req.codexSessionMarker?.trim() || undefined,
      dangerousMode: Boolean(req.dangerousMode),
    });
  }

  if ('error' in plan) {
    return { ok: false, error: `Failed to plan resume command: ${plan.error}` };
  }

  const spawned = await spawnBackendSession({
    id: ptySessionId,
    workspaceId: req.workspaceId || undefined,
    cwd,
    cols: 120,
    rows: 32,
    env: req.workspaceId ? { PULSE_CANVAS_WORKSPACE_ID: req.workspaceId } : undefined,
  });
  if (!spawned.ok) {
    return { ok: false, error: spawned.error ?? 'Failed to spawn PTY for worker resume' };
  }
  if (spawned.reused) {
    return { ok: true, ptySessionId, alive: true, resumed: false };
  }

  writeToSession(ptySessionId, plan.commandLine);
  retrackLocalWorkerLifecycle(ptySessionId);
  return {
    ok: true,
    ptySessionId,
    alive: true,
    resumed: true,
    ...(fallbackFresh ? { fallbackFresh: true } : {}),
  };
}

export function registerWorkerResumeIpc(): void {
  if (registered) return;
  registered = true;
  ipcMain.handle('pty:worker-resume', (_event, req: ResumeWorkerRequest) =>
    resumeLocalWorkerSession(req),
  );
}
