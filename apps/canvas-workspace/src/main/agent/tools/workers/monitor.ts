import { AsyncLocalStorage } from 'node:async_hooks';
import {
  buildWorkerWakeupMessage,
  detectWorkerTerminalState,
  type WorkerAgentType,
  type WorkerWakeupEvent,
} from '@pulse-coder/canvas-agent-tools';
import { getSessionScrollback } from '../../../terminal/session-output';
import { addSessionLifecycleObserver } from '../../../terminal/session-subscribers';
import type { AgentScope } from '../../types';

export interface LocalWorkerWakeupRequest {
  scope: AgentScope;
  sessionId: string;
  message: string;
}

export type LocalWorkerWakeupRunner = (req: LocalWorkerWakeupRequest) => Promise<void>;

export interface TrackLocalWorkerInput {
  dispatchId: string;
  ptySessionId: string;
  agentType: WorkerAgentType;
  title: string;
  workspaceId: string;
  sessionId?: string;
}

const DEFAULT_SETTLE_MS = 8_000;
const WAKEUP_TAIL_CHARS = 4_000;

let wakeupRunner: LocalWorkerWakeupRunner | null = null;
const cleanups = new Map<string, () => void>();
const trackedMeta = new Map<string, TrackLocalWorkerInput & { sessionId: string }>();
const ownerSessionStorage = new AsyncLocalStorage<{ workspaceId: string; sessionId: string }>();

export function setWorkerWakeupRunner(runner: LocalWorkerWakeupRunner | null): void {
  wakeupRunner = runner;
}

/** Bind worker dispatches within an executing turn strictly to that conversation session. */
export function runWithWorkerOwnerSession<T>(
  workspaceId: string,
  sessionId: string,
  fn: () => T,
): T {
  return ownerSessionStorage.run({ workspaceId: workspaceId || '', sessionId }, fn);
}

export function retrackLocalWorkerLifecycle(ptySessionId: string): boolean {
  const meta = trackedMeta.get(ptySessionId);
  if (!meta) return false;
  trackLocalWorkerLifecycle(meta);
  return true;
}

export function trackLocalWorkerLifecycle(
  input: TrackLocalWorkerInput,
  settleMs = DEFAULT_SETTLE_MS,
): void {
  const existing = cleanups.get(input.ptySessionId);
  if (existing) {
    cleanups.delete(input.ptySessionId);
    existing();
  }

  const ambient = ownerSessionStorage.getStore();
  const sessionId =
    input.sessionId ||
    (ambient && ambient.workspaceId === (input.workspaceId || '') ? ambient.sessionId : undefined);
  if (!sessionId) return;

  trackedMeta.set(input.ptySessionId, { ...input, sessionId });

  const scope: AgentScope = input.workspaceId
    ? { kind: 'workspace', workspaceId: input.workspaceId }
    : { kind: 'global' };

  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let lastWakeupTail = '';
  let exited = false;

  const clearSettle = () => {
    if (settleTimer) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
  };

  const emitWakeup = (event: WorkerWakeupEvent) => {
    if (!wakeupRunner) return;
    const message = buildWorkerWakeupMessage(event);
    void wakeupRunner({ scope, sessionId, message }).catch(() => undefined);
  };

  const checkSettledState = () => {
    if (exited) return;
    const tail = getSessionScrollback(input.ptySessionId, WAKEUP_TAIL_CHARS).text ?? '';
    if (!tail.trim() || tail === lastWakeupTail) return;
    const detected = detectWorkerTerminalState(tail);
    if (detected === 'running') return;
    lastWakeupTail = tail;
    emitWakeup({
      dispatchId: input.dispatchId,
      ptySessionId: input.ptySessionId,
      agentType: input.agentType,
      title: input.title,
      status: detected,
      outputTail: tail,
    });
  };

  const unobserve = addSessionLifecycleObserver(input.ptySessionId, {
    onData: () => {
      if (exited) return;
      clearSettle();
      settleTimer = setTimeout(checkSettledState, settleMs);
    },
    onExit: (exitCode) => {
      if (exited) return;
      exited = true;
      clearSettle();
      cleanups.delete(input.ptySessionId);
      const tail = getSessionScrollback(input.ptySessionId, WAKEUP_TAIL_CHARS).text ?? '';
      emitWakeup({
        dispatchId: input.dispatchId,
        ptySessionId: input.ptySessionId,
        agentType: input.agentType,
        title: input.title,
        status: exitCode === 0 ? 'exited' : 'failed',
        exitCode,
        outputTail: tail,
      });
    },
  });

  cleanups.set(input.ptySessionId, () => {
    clearSettle();
    unobserve();
  });
}
