import type { Terminal } from '@xterm/xterm';
import { decodeStructuredWorkerSnapshot } from '@pulse-coder/canvas-agent-tools/worker-dispatch';
import type { PtyConnectionState } from '../../../../../../shared/api/workspace-api';
import { getAgentCommand } from '../../../../config/agentRegistry';
import type { WorkerTerminalTarget } from '../../../../shared/workerTerminalEvents';
import type { CanvasWorkspaceApi } from '../../../../types';
import { planCodingAgentLaunchCommand, resolvePiSessionBinding } from '../../../coding-agent';
import { LEGACY_WORKER_COLS, LEGACY_WORKER_ROWS } from './mobileTerminalGeometry';

export type MobileRecoveryMode = 'none' | 'resume' | 'restart';

const SHELL_READY_FALLBACK_MS = 350;

export function canAutoResumeMobileTarget(target: WorkerTerminalTarget): boolean {
  if (!target.isCanvasAgentNode || target.subscribe) return false;
  if (target.agentType === 'claude-code' || target.agentType === 'agy') {
    return Boolean(target.cliSessionId);
  }
  if (target.agentType === 'codex') {
    return Boolean(target.codexSessionId);
  }
  if (target.agentType === 'pi') {
    return Boolean(target.piSessionKey);
  }
  return false;
}

export function canRestartMobileTarget(
  target: WorkerTerminalTarget,
  useAttachMode: boolean,
): boolean {
  if (!useAttachMode || target.agentType === 'terminal') return true;
  if (target.subscribe) return false;
  if (target.isCanvasAgentNode) return true;
  return Boolean(target.cliSessionId || target.codexSessionId);
}

export function buildMobileAgentRecoveryEnv(
  target: WorkerTerminalTarget,
): Record<string, string> | undefined {
  if (!target.isCanvasAgentNode) return undefined;
  const env: Record<string, string> = {};
  if (target.workspaceId) env.PULSE_CANVAS_WORKSPACE_ID = target.workspaceId;
  if (target.dispatchId) env.PULSE_CANVAS_NODE_ID = target.dispatchId;
  return Object.keys(env).length > 0 ? env : undefined;
}

export interface MobileAgentRecoveryPlan {
  commandLine: string;
  generatedPiSessionKey?: string;
}

export function planMobileAgentRecovery(
  target: WorkerTerminalTarget,
  mode: Exclude<MobileRecoveryMode, 'none'>,
): MobileAgentRecoveryPlan | null {
  if (target.agentType === 'terminal' || target.ptySessionId.startsWith('worker:')) {
    return null;
  }
  const command = getAgentCommand(target.agentType);
  if (!command) return null;
  const shouldResume = mode === 'resume' && canAutoResumeMobileTarget(target);
  const piSession = resolvePiSessionBinding(target.agentType, target.piSessionKey);
  const plan = planCodingAgentLaunchCommand({
    agentType: target.agentType,
    command,
    resume: shouldResume,
    cliSessionId: target.cliSessionId,
    codexSessionId: target.codexSessionId,
    piFlags: piSession.flags(shouldResume),
    prompt: shouldResume ? undefined : target.initialPrompt,
    dangerousMode: target.dangerousMode ?? true,
    agentArgs: target.agentArgs,
  });
  if (!('commandLine' in plan)) return null;
  const generatedPiSessionKey =
    piSession.key && piSession.key !== target.piSessionKey ? piSession.key : undefined;
  return {
    commandLine: plan.commandLine,
    ...(generatedPiSessionKey ? { generatedPiSessionKey } : {}),
  };
}

export function buildMobileAgentRecoveryCommand(
  target: WorkerTerminalTarget,
  mode: Exclude<MobileRecoveryMode, 'none'>,
): string | null {
  return planMobileAgentRecovery(target, mode)?.commandLine ?? null;
}

async function persistMobilePiSessionKey(
  workspaceId: string | undefined,
  nodeId: string,
  piSessionKey: string,
): Promise<void> {
  if (!workspaceId || !nodeId || !piSessionKey) return;
  const storeApi = typeof window !== 'undefined' ? window.canvasWorkspace?.store : undefined;
  if (!storeApi?.load || !storeApi?.save) return;
  try {
    const loaded = await storeApi.load(workspaceId);
    if (!loaded?.ok || !loaded.data || !Array.isArray(loaded.data.nodes)) return;
    let matched = false;
    const nodes = loaded.data.nodes.map((node) => {
      if (node.id !== nodeId || node.type !== 'agent') return node;
      matched = true;
      return {
        ...node,
        data: {
          ...(node.data as Record<string, unknown>),
          piSessionKey,
        },
      };
    });
    if (!matched) return;
    await storeApi.save(workspaceId, { ...loaded.data, nodes });
  } catch {
    // Non-fatal: continue launching even if canvas persistence fails transiently.
  }
}

export function scheduleMobileAgentCommandWrite(
  api: NonNullable<CanvasWorkspaceApi['pty']>,
  sessionId: string,
  commandLine: string,
  isDisposed: () => boolean,
): () => void {
  let sent = false;
  let removePromptListener: (() => void) | undefined;
  let fallbackTimer: number | undefined;

  const flush = () => {
    if (sent || isDisposed()) return;
    sent = true;
    if (fallbackTimer !== undefined) {
      window.clearTimeout(fallbackTimer);
      fallbackTimer = undefined;
    }
    removePromptListener?.();
    removePromptListener = undefined;
    api.write(sessionId, commandLine);
  };

  removePromptListener = api.onData(sessionId, (chunk) => {
    if (chunk.length > 0) flush();
  });
  fallbackTimer = window.setTimeout(flush, SHELL_READY_FALLBACK_MS);

  return () => {
    sent = true;
    if (fallbackTimer !== undefined) {
      window.clearTimeout(fallbackTimer);
      fallbackTimer = undefined;
    }
    removePromptListener?.();
    removePromptListener = undefined;
  };
}

function normalizeHistoryEol(raw: string): string {
  if (!raw) return '';
  const decoded = decodeStructuredWorkerSnapshot(raw);
  const text = decoded ? decoded.logLines.join('\n') : raw;
  return text.includes('\r\n') ? text : text.replace(/\r?\n/g, '\r\n');
}

export async function loadDeadTargetHistory(
  api: NonNullable<CanvasWorkspaceApi['pty']>,
  target: WorkerTerminalTarget,
): Promise<string> {
  if (typeof api.getScrollback === 'function') {
    try {
      const res = await api.getScrollback(target.ptySessionId);
      if (res?.ok && typeof res.text === 'string' && res.text.trim().length > 0) {
        return normalizeHistoryEol(res.text);
      }
    } catch {
      // Fall back to node-saved scrollback when daemon has no record.
    }
  }
  return target.savedScrollback ? normalizeHistoryEol(target.savedScrollback) : '';
}

export interface ConnectMobilePtySessionOptions {
  api: NonNullable<CanvasWorkspaceApi['pty']>;
  term: Terminal;
  target: WorkerTerminalTarget;
  getLatestTarget: () => WorkerTerminalTarget;
  effectiveAttachMode: boolean;
  recoveryMode: MobileRecoveryMode;
  zh: boolean;
  isDisposed: () => boolean;
  hasRemoteSize: () => boolean;
  handleRemoteGeometry: (cols: number, rows?: number) => void;
  setConnState: (state: PtyConnectionState) => void;
  setLastSentPtySize: (size: { cols: number; rows: number }) => void;
  setLeaseId: (leaseId: string | undefined) => void;
  onSessionExit?: (sessionId: string, code: number) => void;
  onAutoResumeRequested: () => void;
  onConnected: () => void;
}

export function connectMobilePtySession(opts: ConnectMobilePtySessionOptions): () => void {
  let removeData: (() => void) | undefined;
  let removeExit: (() => void) | undefined;
  let cancelPendingCommand: (() => void) | undefined;

  void (async () => {
    let sawFirstChunk = false;
    const onData = (data: string) => {
      if (opts.isDisposed()) return;
      if (!sawFirstChunk) {
        sawFirstChunk = true;
        if (
          opts.effectiveAttachMode &&
          !opts.hasRemoteSize() &&
          opts.target.agentType !== 'terminal'
        ) {
          opts.handleRemoteGeometry(LEGACY_WORKER_COLS, LEGACY_WORKER_ROWS);
        }
      }
      opts.term.write(data);
    };

    const onExit = (code: number) => {
      if (opts.isDisposed()) return;
      if (
        code < 0 &&
        opts.effectiveAttachMode &&
        canAutoResumeMobileTarget(opts.getLatestTarget())
      ) {
        opts.onAutoResumeRequested();
        return;
      }
      void (async () => {
        if (code < 0 && !sawFirstChunk) {
          const history = await loadDeadTargetHistory(opts.api, opts.getLatestTarget());
          if (opts.isDisposed()) return;
          if (history) {
            sawFirstChunk = true;
            opts.term.write(history);
          }
        }
        if (opts.isDisposed()) return;
        opts.setConnState({
          status: 'exited',
          exitCode: code,
          reason: code < 0 ? 'not_found' : 'process',
        });
        opts.onSessionExit?.(opts.target.ptySessionId, code);
        opts.term.writeln(
          code < 0
            ? `\r\n\x1b[2m[${opts.zh ? '终端会话已结束或不可连接' : 'Terminal session is no longer running'}]\x1b[0m`
            : `\r\n\x1b[2m[Process exited with code ${code}]\x1b[0m`,
        );
      })();
    };

    if (opts.effectiveAttachMode) {
      const subscribeFn = opts.target.subscribe ?? opts.api.subscribe;
      if (!subscribeFn) {
        opts.setConnState({
          status: 'error',
          message: opts.zh ? '终端连接不可用' : 'Terminal subscription unavailable',
          retryable: false,
        });
        return;
      }
      removeData = opts.target.workspaceId
        ? subscribeFn(opts.target.ptySessionId, onData, onExit, opts.target.workspaceId)
        : subscribeFn(opts.target.ptySessionId, onData, onExit);
      if (!opts.api.onState) opts.setConnState({ status: 'live', transport: 'ws' });
      opts.setLastSentPtySize({ cols: opts.term.cols, rows: opts.term.rows });
    } else {
      const res = await opts.api.spawn(
        opts.target.ptySessionId,
        opts.term.cols,
        opts.term.rows,
        opts.target.cwd,
        opts.target.workspaceId,
        buildMobileAgentRecoveryEnv(opts.getLatestTarget()),
      );
      if (opts.isDisposed()) {
        if (res.ok && res.leaseId) opts.api.kill(opts.target.ptySessionId, res.leaseId);
        return;
      }
      if (!res.ok) {
        opts.term.writeln(
          `\x1b[31mFailed to attach terminal: ${res.error ?? 'unknown error'}\x1b[0m`,
        );
        opts.setConnState({
          status: 'error',
          message: res.error ?? (opts.zh ? '无法连接终端' : 'Failed to attach terminal'),
          retryable: true,
        });
        return;
      }
      opts.setLeaseId(res.leaseId);
      if (res.reused && typeof res.cols === 'number') {
        opts.handleRemoteGeometry(res.cols, res.rows);
      }
      if (!opts.api.onState) opts.setConnState({ status: 'live', transport: 'ws' });
      removeData = opts.api.onData(opts.target.ptySessionId, onData);
      removeExit = opts.api.onExit(opts.target.ptySessionId, onExit);
      if (opts.recoveryMode !== 'none' && !res.reused) {
        const latestTarget = opts.getLatestTarget();
        const plan = planMobileAgentRecovery(latestTarget, opts.recoveryMode);
        if (plan) {
          if (plan.generatedPiSessionKey) {
            latestTarget.piSessionKey = plan.generatedPiSessionKey;
            await persistMobilePiSessionKey(
              latestTarget.workspaceId,
              latestTarget.dispatchId,
              plan.generatedPiSessionKey,
            );
            if (opts.isDisposed()) return;
          }
          cancelPendingCommand = scheduleMobileAgentCommandWrite(
            opts.api,
            opts.target.ptySessionId,
            plan.commandLine,
            opts.isDisposed,
          );
        }
      }
    }
    opts.onConnected();
  })();

  return () => {
    cancelPendingCommand?.();
    removeData?.();
    removeExit?.();
  };
}
