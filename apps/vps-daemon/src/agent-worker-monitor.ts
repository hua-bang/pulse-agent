import { existsSync } from 'node:fs';
import {
  detectWorkerTerminalState,
  isWorkerAgentType,
  planWorkerLaunchCommand,
  type WorkerAgentType,
  type WorkerLifecycleStatus,
  type WorkerWakeupEvent,
} from '@pulse-coder/canvas-agent-tools';
import { findCodexThreadByMarker } from '@pulse-coder/canvas-agent-tools/codex-sessions';
import { resolveSpawnCwd, type PtyHub } from './pty-hub.js';
import { GLOBAL_CHAT_SCOPE_ID, type AuthPrincipal } from './shares.js';

export interface TrackedWorkerMeta {
  dispatchId: string;
  ptySessionId: string;
  agentType: WorkerAgentType;
  title: string;
  workspaceId: string;
  sessionId: string;
  principal?: AuthPrincipal;
}

export interface WorkerLifecycleMonitor {
  track(meta: TrackedWorkerMeta): void;
  retrack(ptySessionId: string): boolean;
  getStatus(ptySessionId: string): WorkerLifecycleStatus | undefined;
  dispose(): void;
}

export interface CreateWorkerLifecycleMonitorOptions {
  ptyHub: PtyHub;
  onWakeup: (meta: TrackedWorkerMeta, event: WorkerWakeupEvent) => void | Promise<void>;
  /** Silence window after output before checking for waiting_input / idle prompts. */
  settleMs?: number;
}

const DEFAULT_SETTLE_MS = 8_000;
const WAKEUP_TAIL_CHARS = 4_000;

export function createWorkerLifecycleMonitor(
  opts: CreateWorkerLifecycleMonitorOptions,
): WorkerLifecycleMonitor {
  const { ptyHub, onWakeup, settleMs = DEFAULT_SETTLE_MS } = opts;
  const statuses = new Map<string, WorkerLifecycleStatus>();
  const cleanups = new Map<string, () => void>();
  const trackedMeta = new Map<string, TrackedWorkerMeta>();

  const stopTracking = (ptySessionId: string) => {
    const cleanup = cleanups.get(ptySessionId);
    if (cleanup) {
      cleanups.delete(ptySessionId);
      cleanup();
    }
  };

  const track = (meta: TrackedWorkerMeta) => {
    stopTracking(meta.ptySessionId);
    trackedMeta.set(meta.ptySessionId, meta);
    statuses.set(meta.ptySessionId, 'running');

      let settleTimer: ReturnType<typeof setTimeout> | null = null;
      let lastWakeupTail = '';
      let exited = false;

      const clearSettle = () => {
        if (settleTimer) {
          clearTimeout(settleTimer);
          settleTimer = null;
        }
      };

      const checkSettledState = () => {
        if (exited) return;
        const tail = ptyHub.getScrollback(meta.ptySessionId, WAKEUP_TAIL_CHARS) ?? '';
        if (!tail.trim() || tail === lastWakeupTail) return;
        const detected = detectWorkerTerminalState(tail);
        if (detected === 'running') {
          statuses.set(meta.ptySessionId, 'running');
          return;
        }
        statuses.set(meta.ptySessionId, detected);
        lastWakeupTail = tail;
        void Promise.resolve(
          onWakeup(meta, {
            dispatchId: meta.dispatchId,
            ptySessionId: meta.ptySessionId,
            agentType: meta.agentType,
            title: meta.title,
            status: detected,
            outputTail: tail,
          }),
        ).catch(() => undefined);
      };

      const unobserve = ptyHub.observeSession(meta.ptySessionId, {
        onData: () => {
          if (exited) return;
          statuses.set(meta.ptySessionId, 'running');
          clearSettle();
          settleTimer = setTimeout(checkSettledState, settleMs);
        },
        onExit: (exitCode) => {
          if (exited) return;
          exited = true;
          clearSettle();
          const finalStatus: 'exited' | 'failed' = exitCode === 0 ? 'exited' : 'failed';
          statuses.set(meta.ptySessionId, finalStatus);
          const tail = ptyHub.getScrollback(meta.ptySessionId, WAKEUP_TAIL_CHARS) ?? '';
          cleanups.delete(meta.ptySessionId);
          void Promise.resolve(
            onWakeup(meta, {
              dispatchId: meta.dispatchId,
              ptySessionId: meta.ptySessionId,
              agentType: meta.agentType,
              title: meta.title,
              status: finalStatus,
              exitCode,
              outputTail: tail,
            }),
          ).catch(() => undefined);
        },
      });

      cleanups.set(meta.ptySessionId, () => {
        clearSettle();
        unobserve();
      });
  };

  return {
    track,
    retrack(ptySessionId: string) {
      const meta = trackedMeta.get(ptySessionId);
      if (!meta || !ptyHub.has(ptySessionId)) return false;
      track(meta);
      return true;
    },
    getStatus(ptySessionId: string) {
      return statuses.get(ptySessionId);
    },
    dispose() {
      for (const cleanup of cleanups.values()) cleanup();
      cleanups.clear();
    },
  };
}

export interface ResumeVpsWorkerRequest {
  ptySessionId: string;
  agentType: string;
  cwd?: string;
  workspaceId?: string;
  cliSessionId?: string;
  codexSessionMarker?: string;
  dangerousMode?: boolean;
}

export type ResumeVpsWorkerResult =
  | { ok: true; ptySessionId: string; alive: true; resumed: boolean; fallbackFresh?: boolean }
  | { ok: false; error: string };

export async function resumeVpsWorkerSession(
  ptyHub: PtyHub,
  req: ResumeVpsWorkerRequest,
  defaultWorkDir: string,
  principal: AuthPrincipal = { kind: 'admin' },
): Promise<ResumeVpsWorkerResult> {
  const ptySessionId = req.ptySessionId?.trim();
  if (!ptySessionId) return { ok: false, error: 'ptySessionId is required' };

  if (ptyHub.has(ptySessionId)) {
    return { ok: true, ptySessionId, alive: true, resumed: false };
  }

  if (!isWorkerAgentType(req.agentType)) {
    return { ok: false, error: `Unsupported worker agentType: ${String(req.agentType)}` };
  }

  const explicitCwd = req.cwd?.trim();
  const cwd = resolveSpawnCwd(
    [explicitCwd && existsSync(explicitCwd) ? explicitCwd : undefined],
    defaultWorkDir,
  );
  const effectiveWorkspaceId =
    req.workspaceId && req.workspaceId !== GLOBAL_CHAT_SCOPE_ID ? req.workspaceId : undefined;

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
    // If no resumable session id was found (e.g. worker exited before creating one),
    // start a fresh interactive CLI in the same cwd so the user is never stranded.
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

  const spawnRes = await ptyHub.spawnOrReuse(
    {
      id: ptySessionId,
      workspaceId: effectiveWorkspaceId,
      cwd,
      env: effectiveWorkspaceId
        ? { PULSE_CANVAS_WORKSPACE_ID: effectiveWorkspaceId }
        : undefined,
    },
    principal,
  );
  if (!spawnRes.ok) {
    return { ok: false, error: spawnRes.error };
  }

  const wrote = ptyHub.write(ptySessionId, plan.commandLine);
  if (!wrote) {
    return { ok: false, error: `PTY spawned (${ptySessionId}) but failed to write resume command` };
  }

  return {
    ok: true,
    ptySessionId,
    alive: true,
    resumed: true,
    ...(fallbackFresh ? { fallbackFresh: true } : {}),
  };
}
