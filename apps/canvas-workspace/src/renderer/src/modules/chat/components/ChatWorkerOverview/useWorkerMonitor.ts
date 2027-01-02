import { useEffect, useMemo, useRef, useState } from 'react';
import {
  decodeStructuredWorkerSnapshot,
  stripAnsiControlChars,
  summarizeWorkerTerminalOutput,
  type StructuredWorkerSnapshot,
} from '@pulse-coder/canvas-agent-tools/worker-dispatch';
import { GLOBAL_CHAT_STORE_ID } from '../../../../../../shared/agent-chat';
import { canControlWorker, hasWorkerViews } from './useWorkerLayout';
import { isWebWorkerPty } from '../../../../shared/workerTerminalEvents';
import { useI18n } from '../../../../i18n';
import type { WorkerDispatchCardData } from '../ChatMessage/ChatToolCalls/DelegationCards';
import { workerProgressLines } from '../ChatMessage/ChatToolCalls/workerCardSteps';
import type {
  WorkerInputKind,
  WorkerOverviewEntry,
  WorkerOverviewState,
  WorkerSyncState,
} from './context';
import { WORKER_ACTIVE_STATES, WORKER_TERMINAL_STATES } from './workerStatusFormat';

const labels: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity (agy)',
  worker: 'Worker',
};

type Reading = {
  state: WorkerOverviewState;
  syncState?: WorkerSyncState;
  snapshot?: StructuredWorkerSnapshot;
  summaryLine?: string;
  logLines?: string[];
};

function isNavigatorOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function preserveLastSnapshot(
  previous: StructuredWorkerSnapshot | undefined,
  syncState: Exclude<WorkerSyncState, 'live'> = 'reconnecting',
): Reading {
  if (!previous) {
    return {
      state: syncState === 'syncing' ? 'unknown' : 'unavailable',
      syncState,
    };
  }
  return {
    snapshot: previous,
    state: previous.state,
    summaryLine: previous.summaryLine,
    logLines: previous.logLines,
    syncState,
  };
}

function readOutput(
  text: string,
  id: string,
  conversationKey?: string,
  workspaceId?: string,
  alive = true,
): Reading {
  const snapshot = decodeStructuredWorkerSnapshot(text);
  if (snapshot) {
    if (
      snapshot.ptySessionId !== id ||
      (workspaceId && snapshot.workspaceId && snapshot.workspaceId !== workspaceId) ||
      (conversationKey && snapshot.sessionId && snapshot.sessionId !== conversationKey) ||
      !(
        WORKER_ACTIVE_STATES.has(snapshot.state) ||
        WORKER_TERMINAL_STATES.has(snapshot.state) ||
        snapshot.state === 'idle'
      )
    ) {
      return { state: 'unavailable' };
    }
    return {
      snapshot,
      state: snapshot.state,
      summaryLine: snapshot.summaryLine,
      logLines: snapshot.logLines,
    };
  }
  const parsed = summarizeWorkerTerminalOutput(text, alive, 12);
  const uncertain = parsed.state === 'starting' && !alive;
  return {
    state: uncertain ? 'unavailable' : parsed.state,
    summaryLine: uncertain ? undefined : parsed.summaryLine,
    logLines: stripAnsiControlChars(text).split('\n'),
  };
}

/** Reject stale controls before writing, attaching, or changing execution mode. */
export async function verifyWorkerIdentity(
  expected: Pick<
    WorkerOverviewEntry,
    | 'dispatchId'
    | 'ptySessionId'
    | 'agentType'
    | 'mode'
    | 'startedAt'
    | 'cliSessionId'
    | 'codexSessionId'
    | 'sessionId'
    | 'workspaceId'
  >,
) {
  const { ptySessionId, workspaceId } = expected;
  const pty = window.canvasWorkspace?.pty;
  if (!pty || !expected.sessionId || !canControlWorker()) return false;
  const result = await pty.getScrollback(ptySessionId, 8000, workspaceId);
  const current = result.ok ? decodeStructuredWorkerSnapshot(result.text) : null;
  if (
    !current ||
    current.ptySessionId !== ptySessionId ||
    current.dispatchId !== expected.dispatchId ||
    current.agentType !== expected.agentType ||
    current.sessionId !== expected.sessionId ||
    (current.workspaceId ?? GLOBAL_CHAT_STORE_ID) !== (workspaceId ?? GLOBAL_CHAT_STORE_ID) ||
    current.mode !== expected.mode ||
    current.startedAt !== expected.startedAt ||
    (expected.cliSessionId && current.cliSessionId !== expected.cliSessionId) ||
    (expected.codexSessionId && current.codexSessionId !== expected.codexSessionId)
  ) {
    return false;
  }
  if (
    current.mode === 'terminal' &&
    (current.finishedAt !== undefined || !(await pty.getCwd(ptySessionId, workspaceId)).ok)
  ) {
    return false;
  }
  return canControlWorker();
}

export function useWorkerMonitor(
  card: WorkerDispatchCardData,
  {
    revision = '',
    enabled = true,
    conversationKey,
  }: {
    revision?: string;
    enabled?: boolean;
    conversationKey?: string;
  },
) {
  const { language } = useI18n();
  const { ptySessionId, workspaceId } = card;
  const [reading, setReading] = useState<Reading>({ state: 'unknown' });
  const [stopStatus, setStopStatus] = useState<WorkerOverviewEntry['stopStatus']>();
  const controls = useRef<{
    refresh: () => Promise<void>;
    stop: () => void;
    resume: () => void;
  } | null>(null);
  const latest = useRef<StructuredWorkerSnapshot | undefined>(undefined);
  const previousRevision = useRef(revision);
  const canRead = enabled && Boolean(ptySessionId && !card.error && card.status !== 'failed');

  useEffect(() => {
    if (!canRead) return;
    if (latest.current && latest.current.ptySessionId !== ptySessionId) {
      latest.current = undefined;
    }
    let generation = 0;
    let pending: Promise<void> | undefined;
    let timer: number | undefined;
    let stopTimer: number | undefined;
    let staleReads = 0;
    let failedReads = 0;
    let awaitingChange = previousRevision.current !== revision;
    previousRevision.current = revision;
    let verifyRestoredSend = Boolean(revision) && !latest.current;

    function clearStop() {
      window.clearTimeout(stopTimer);
      stopTimer = undefined;
      setStopStatus(undefined);
    }

    function invalidate() {
      generation++;
      pending = undefined;
      window.clearTimeout(timer);
    }

    async function poll(request: number) {
      let next: Reading;
      try {
        let response = await window.canvasWorkspace?.pty?.getScrollback?.(
          ptySessionId,
          8000,
          workspaceId,
        );
        if (
          response?.ok &&
          response.text &&
          !decodeStructuredWorkerSnapshot(response.text) &&
          stripAnsiControlChars(response.text).trim().length === 0
        ) {
          response = await window.canvasWorkspace?.pty?.getScrollback?.(
            ptySessionId,
            30000,
            workspaceId,
          );
        }
        if (response?.ok && response.text) {
          failedReads = 0;
          const isStructured = Boolean(decodeStructuredWorkerSnapshot(response.text));
          const getCwd = !isStructured ? window.canvasWorkspace?.pty?.getCwd : undefined;
          const cwd = getCwd ? await getCwd(ptySessionId, workspaceId) : { ok: true };
          const explicitWorking =
            !isStructured && /state=working/i.test(stripAnsiControlChars(response.text));
          next = {
            ...readOutput(
              response.text,
              ptySessionId,
              conversationKey,
              workspaceId,
              Boolean(cwd?.ok) || explicitWorking,
            ),
            syncState: 'live',
          };
        } else {
          failedReads++;
          next = preserveLastSnapshot(
            latest.current,
            isNavigatorOffline() || failedReads >= 3 ? 'offline' : 'reconnecting',
          );
        }
      } catch {
        failedReads++;
        next = preserveLastSnapshot(
          latest.current,
          isNavigatorOffline() || failedReads >= 3 ? 'offline' : 'reconnecting',
        );
      }
      if (generation !== request) return;
      pending = undefined;
      const snapshot = next.snapshot;
      const previous = latest.current;
      const disconnected = next.syncState === 'reconnecting' || next.syncState === 'offline';
      const terminal = WORKER_TERMINAL_STATES.has(next.state);
      const timestamp = snapshot?.updatedAt ?? snapshot?.finishedAt ?? snapshot?.startedAt;
      const lastTimestamp = previous?.updatedAt ?? previous?.finishedAt ?? previous?.startedAt;
      const stale =
        !disconnected &&
        snapshot &&
        previous &&
        (snapshot.startedAt < previous.startedAt ||
          (timestamp !== undefined && lastTimestamp !== undefined && timestamp < lastTimestamp) ||
          (terminal &&
            (awaitingChange || WORKER_ACTIVE_STATES.has(previous.state)) &&
            timestamp === lastTimestamp &&
            snapshot.finishedAt === previous.finishedAt));
      staleReads = stale ? staleReads + 1 : 0;
      if (staleReads >= 3) {
        setReading(preserveLastSnapshot(latest.current, 'offline'));
      }
      if (!stale) {
        if (snapshot && !disconnected) latest.current = snapshot;
        if (next.state !== 'unavailable' && !disconnected) awaitingChange = false;
        if (terminal && !disconnected) clearStop();
        setReading(next);
      }
      if (terminal && !stale && !disconnected && !verifyRestoredSend) return;
      verifyRestoredSend = false;
      const delay =
        staleReads >= 3 || disconnected || next.state === 'idle' || next.state === 'unavailable'
          ? 6000
          : 800;
      timer = window.setTimeout(() => {
        if (!document.hidden) void refresh();
      }, delay);
    }

    function refresh() {
      if (pending) return pending;
      window.clearTimeout(timer);
      const request = generation;
      pending = Promise.resolve().then(() => {
        if (generation === request) return poll(request);
      });
      return pending;
    }

    async function stop() {
      if (stopTimer !== undefined) return;
      invalidate();
      const request = generation;
      setStopStatus('pending');
      stopTimer = window.setTimeout(() => {
        stopTimer = undefined;
        setStopStatus('unconfirmed');
      }, 5000);
      try {
        const result = workspaceId
          ? window.canvasWorkspace.pty.kill(ptySessionId, undefined, workspaceId)
          : window.canvasWorkspace.pty.kill(ptySessionId);
        void refresh();
        await result;
      } catch {
        if (request !== generation || stopTimer === undefined) return;
        clearStop();
        setStopStatus('failed');
        void refresh();
      }
    }

    controls.current = {
      refresh,
      stop,
      resume: () => {
        invalidate();
        clearStop();
        awaitingChange = true;
        setReading(preserveLastSnapshot(latest.current, 'syncing'));
        timer = window.setTimeout(refresh, 350);
      },
    };
    clearStop();
    if (awaitingChange) setReading(preserveLastSnapshot(latest.current, 'syncing'));
    void refresh();
    const sync = () => {
      if (!document.hidden) void refresh();
    };
    window.addEventListener('focus', sync);
    document.addEventListener('visibilitychange', sync);
    return () => {
      invalidate();
      window.clearTimeout(stopTimer);
      controls.current = null;
      window.removeEventListener('focus', sync);
      document.removeEventListener('visibilitychange', sync);
    };
  }, [canRead, ptySessionId, workspaceId, revision, conversationKey]);

  const snapshot = reading.snapshot;
  const error = card.error || (reading.state === 'error' ? snapshot?.error : undefined);
  const agentType = snapshot?.agentType || card.agentType;
  const agentLabel = labels[agentType] ?? agentType;
  const escaped = agentLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const title = (snapshot?.title || card.title).trim();
  const progressLines = useMemo(() => {
    const zh = language === 'zh';
    const lines = workerProgressLines(
      reading.snapshot?.progressLines ?? reading.logLines ?? [],
      zh,
    );
    return lines.length ? lines : workerProgressLines([reading.summaryLine || ''], zh);
  }, [reading, language]);
  const resumable =
    snapshot?.resumable ??
    Boolean(
      ((agentType === 'claude-code' || agentType === 'agy') && (snapshot?.cliSessionId || card.cliSessionId)) ||
        (agentType === 'codex' && snapshot?.codexSessionId),
    );
  const entry: WorkerOverviewEntry = {
    dispatchId: card.dispatchId,
    ptySessionId,
    workspaceId,
    agentType,
    agentLabel,
    title: title.replace(new RegExp(`^${escaped}\\s*[:：\\-·—]\\s*`, 'i'), '').trim() || title,
    cwd: snapshot?.cwd || card.cwd,
    cliSessionId: snapshot?.cliSessionId || card.cliSessionId,
    codexSessionId: snapshot?.codexSessionId,
    resumable,
    promptPreview: snapshot?.promptPreview || card.prompt,
    steps: snapshot?.steps,
    deniedActions: snapshot?.deniedActions,
    state: card.error || card.status === 'failed' ? 'error' : reading.state,
    syncState: reading.syncState,
    controlOwner: snapshot?.controlOwner,
    stopStatus,
    sessionId: snapshot?.sessionId,
    interactive: snapshot?.interactive,
    mode: snapshot?.mode,
    startedAt: snapshot?.startedAt,
    turnStartedAt: snapshot?.turnStartedAt,
    finishedAt: snapshot?.finishedAt,
    stepCount: snapshot?.stepCount,
    stepSeq: snapshot?.stepSeq,
    attentionPrompt: snapshot?.attentionPrompt,
    model: snapshot?.model,
    device: snapshot?.device,
    finalResult: snapshot?.finalResult,
    error,
    summaryLine: error || progressLines.at(-1),
    progressLines,
    logLines: reading.logLines,
  };

  async function sendInput(text: string, submit = true, kind?: WorkerInputKind) {
    const pty = window.canvasWorkspace?.pty;
    if (hasWorkerViews()) {
      const control = controls.current;
      if (
        !isWebWorkerPty(pty) ||
        !control ||
        !snapshot?.sessionId ||
        snapshot.sessionId !== conversationKey ||
        snapshot.dispatchId !== card.dispatchId ||
        !(await verifyWorkerIdentity(snapshot)) ||
        control !== controls.current
      ) {
        throw new Error('Worker unavailable');
      }
      const terminal = snapshot.mode === 'terminal';
      const outcome = await pty.submitWorkerInput(
        ptySessionId,
        terminal && submit ? text + '\r' : text,
        {
          dispatchId: snapshot.dispatchId,
          sessionId: snapshot.sessionId,
          startedAt: snapshot.startedAt,
          mode: snapshot.mode,
        },
        kind,
        workspaceId,
      );
      if (control === controls.current) {
        if (outcome === 'accepted') control.resume();
        else void control.refresh();
      }
      if (outcome !== 'accepted') throw new Error(outcome);
      return;
    }
    if (!pty || !controls.current) return;
    pty.write(ptySessionId, text);
    controls.current.resume();
    // Only send an extra Enter keystroke when writing to a live interactive PTY.
    // A StopFailure hook sets state="error" without exiting the PTY (finishedAt stays undefined).
    // Structured workers and exited/stopped terminals route pty.write directly to sendFollowUp.
    const isLivePty =
      !snapshot ||
      (snapshot.mode === 'terminal' &&
        snapshot.finishedAt === undefined &&
        snapshot.state !== 'exited' &&
        snapshot.state !== 'stopped');
    if (submit && isLivePty) {
      await new Promise((resolve) => window.setTimeout(resolve, 40));
      pty.write(ptySessionId, '\r');
    }
  }

  return {
    entry,
    sendInput,
    stop: () => controls.current?.stop(),
    refresh: async () => controls.current?.refresh(),
  };
}
