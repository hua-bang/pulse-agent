import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  detectNewAgySession,
  getAgyTranscriptPath,
  type AgySessionBaseline,
} from './agy-sessions.js';
import { findCodexRolloutByMarker } from './codex-sessions.js';
import {
  buildStructuredWorkerSpec,
  encodeStructuredWorkerSnapshot,
  parseStructuredWorkerJsonlLine,
  parseWorkerTranscriptJsonlLine,
  planWorkerLaunchCommand,
  stripAnsiControlChars,
  type StructuredWorkerDelta,
  type StructuredWorkerSnapshot,
  type StructuredWorkerStep,
  type WorkerAgentType,
  type WorkerControlOwner,
} from './worker-dispatch.js';
import {
  cleanupWorkerHookFiles,
  prepareWorkerPtyHooks,
  readAppendedFileLines,
  WorkerHookWatcher,
  type PreparedWorkerPtyHooks,
  type WorkerHookStatusEvent,
} from './worker-hooks.js';

const MAX_LOG_LINES = 80;
const MAX_STEPS = 80;
const MAX_RETAINED_RUNS = 40;
const DEFAULT_RUN_TIMEOUT_MS = 60 * 60_000;
const DEFAULT_BATCH_PARTIAL_TIMEOUT_MS = 3 * 60_000;
const CODEX_ROLLOUT_POLL_MS = 1_000;
const CODEX_ROLLOUT_MAX_WAIT_MS = 15_000;
const AGY_SESSION_POLL_MS = 1_000;
const AGY_SESSION_MAX_WAIT_MS = 30_000;
const TRANSCRIPT_WAIT_POLL_MS = 500;
const TRANSCRIPT_WAIT_MAX_MS = 60_000;
const DEFAULT_PERSIST_PATH = join(homedir(), '.pulse-coder', 'worker-snapshots.json');
const ACTIVE_STATES = new Set(['starting', 'running', 'needs_attention']);

export interface StartStructuredWorkerInput {
  dispatchId: string;
  ptySessionId: string;
  agentType: WorkerAgentType;
  title: string;
  prompt: string;
  cwd: string;
  workspaceId?: string;
  sessionId?: string;
  batchId?: string;
  notifyOnComplete?: boolean;
  cliSessionId?: string;
  codexSessionId?: string;
  dangerousMode?: boolean;
  commandOverride?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
}

interface ManagedStructuredRun {
  snapshot: StructuredWorkerSnapshot;
  dangerousMode: boolean;
  commandOverride?: string;
  env?: Record<string, string>;
  child: ChildProcess | null;
  timer?: ReturnType<typeof setTimeout>;
  stderrTail: string[];
  pendingFollowUps?: string[];
  takeoverConsumed?: boolean;
  turnCount?: number;
  stepSeq?: number;
  lastHook?: WorkerHookStatusEvent;
  activeToolSteps?: Map<string, string>;
  transcriptPath?: string;
  transcriptOffset?: number;
  transcriptWatcher?: FSWatcher;
  transcriptRetryTimer?: ReturnType<typeof setInterval>;
  codexRolloutTimer?: ReturnType<typeof setInterval>;
  agySessionTimer?: ReturnType<typeof setInterval>;
}

function isSnapshotResumable(s: Pick<StructuredWorkerSnapshot, 'agentType' | 'cliSessionId' | 'codexSessionId'>): boolean {
  return (
    ((s.agentType === 'claude-code' || s.agentType === 'agy') && Boolean(s.cliSessionId)) ||
    (s.agentType === 'codex' && Boolean(s.codexSessionId))
  );
}

function cloneSnapshot(s: StructuredWorkerSnapshot): StructuredWorkerSnapshot {
  return {
    ...s,
    logLines: [...s.logLines],
    ...(s.steps ? { steps: s.steps.map((step) => ({ ...step })) } : {}),
    ...(s.deniedActions ? { deniedActions: [...s.deniedActions] } : {}),
    ...(s.progressLines ? { progressLines: [...s.progressLines] } : {}),
  };
}

function appendLog(lines: string[], line: string): void {
  const clean = line.trim();
  if (!clean) return;
  if (lines[lines.length - 1] === clean) return;
  lines.push(clean);
  if (lines.length > MAX_LOG_LINES) {
    lines.splice(0, lines.length - MAX_LOG_LINES);
  }
}

function appendStep(run: ManagedStructuredRun, step: Omit<StructuredWorkerStep, 'id'>): StructuredWorkerStep {
  const s = run.snapshot;
  s.steps ??= [];
  run.stepSeq = (run.stepSeq ?? s.stepSeq ?? s.steps.length) + 1;
  s.stepSeq = run.stepSeq;
  const created: StructuredWorkerStep = { id: `step-${run.stepSeq}`, ...step };
  s.steps.push(created);
  if (s.steps.length > MAX_STEPS) {
    s.steps.splice(0, s.steps.length - MAX_STEPS);
  }
  return created;
}

function settleRunningSteps(s: StructuredWorkerSnapshot, status: 'done' | 'error'): void {
  if (!s.steps || s.steps.length === 0) return;
  const now = Date.now();
  for (const step of s.steps) {
    if (step.status !== 'running') continue;
    step.status = status;
    if (step.durationMs === undefined && step.startedAt !== undefined) {
      step.durationMs = Math.max(0, now - step.startedAt);
    }
  }
}

function appendThinkingDelta(run: ManagedStructuredRun, rawText: string, ts: number): boolean {
  const text = rawText.trim();
  if (!text) return false;
  const turn = run.turnCount ?? 1;
  const last = run.snapshot.steps?.at(-1);
  if (last && last.kind === 'thinking' && last.turn === turn) {
    const prev = last.detail ?? '';
    if (prev === text || prev.endsWith(text)) return false;
    last.detail = text.startsWith(prev)
      ? text.slice(0, 4096)
      : `${prev}\n${text}`.slice(0, 4096);
    return true;
  }
  appendStep(run, {
    kind: 'thinking',
    detail: text.slice(0, 4096),
    status: 'done',
    startedAt: ts,
    turn,
  });
  return true;
}

function appendTextDelta(run: ManagedStructuredRun, rawText: string, ts: number): boolean {
  const text = rawText.trim();
  if (!text) return false;
  const turn = run.turnCount ?? 1;
  const last = run.snapshot.steps?.at(-1);
  if (last && last.kind === 'text' && last.speaker === 'assistant' && last.turn === turn) {
    const prev = last.detail ?? '';
    if (prev === text || prev.endsWith(text)) return false;
    last.detail = text.startsWith(prev)
      ? text.slice(0, 8192)
      : `${prev}\n\n${text}`.slice(0, 8192);
    return true;
  }
  appendStep(run, {
    kind: 'text',
    speaker: 'assistant',
    detail: text.slice(0, 8192),
    status: 'done',
    startedAt: ts,
    turn,
  });
  return true;
}

function closeTranscriptWatcher(run: ManagedStructuredRun): void {
  if (run.transcriptRetryTimer) {
    clearInterval(run.transcriptRetryTimer);
    run.transcriptRetryTimer = undefined;
  }
  if (!run.transcriptWatcher) return;
  try {
    run.transcriptWatcher.close();
  } catch {
    // Ignore close errors.
  }
  run.transcriptWatcher = undefined;
}

function clearCodexRolloutTimer(run: ManagedStructuredRun): void {
  if (!run.codexRolloutTimer) return;
  clearInterval(run.codexRolloutTimer);
  run.codexRolloutTimer = undefined;
}

function clearAgySessionTimer(run: ManagedStructuredRun): void {
  if (!run.agySessionTimer) return;
  clearInterval(run.agySessionTimer);
  run.agySessionTimer = undefined;
}

function applyDelta(run: ManagedStructuredRun, delta: StructuredWorkerDelta): void {
  const s = run.snapshot;
  switch (delta.kind) {
    case 'model':
      s.model = delta.model;
      return;
    case 'session':
      if (s.agentType === 'claude-code' || s.agentType === 'agy') s.cliSessionId = delta.sessionId;
      else s.codexSessionId = delta.sessionId;
      s.resumable = isSnapshotResumable(s);
      return;
    case 'tool_start': {
      s.state = 'running';
      s.stepCount += 1;
      const label = delta.detail ? `${delta.toolName}: ${delta.detail}` : delta.toolName;
      s.currentTool = label;
      s.summaryLine = `▶ ${label}`;
      appendLog(s.logLines, `▶ ${label}`);
      appendStep(run, {
        kind: 'tool',
        toolName: delta.toolName,
        detail: delta.detail,
        status: 'running',
        startedAt: Date.now(),
        turn: run.turnCount ?? 1,
      });
      return;
    }
    case 'tool_end': {
      const steps = s.steps ?? [];
      let matched: StructuredWorkerStep | undefined;
      for (let i = steps.length - 1; i >= 0; i--) {
        const candidate = steps[i];
        if (candidate.kind !== 'tool' || candidate.status !== 'running') continue;
        if (!delta.toolName || candidate.toolName === delta.toolName) {
          matched = candidate;
          break;
        }
      }
      if (matched) {
        matched.status = delta.failed ? 'error' : 'done';
        if (!matched.detail && delta.detail) {
          matched.detail = delta.detail;
          const bareLine = `▶ ${matched.toolName ?? ''}`;
          const lastIdx = s.logLines.lastIndexOf(bareLine);
          if (lastIdx >= 0) {
            s.logLines[lastIdx] = `${bareLine}: ${delta.detail}`;
          }
        }
        matched.durationMs =
          delta.durationMs ??
          (matched.startedAt !== undefined ? Math.max(0, Date.now() - matched.startedAt) : undefined);
      } else if (delta.toolName) {
        s.stepCount += 1;
        const label = delta.detail ? `${delta.toolName}: ${delta.detail}` : delta.toolName;
        s.summaryLine = `▶ ${label}`;
        appendLog(s.logLines, `▶ ${label}`);
        appendStep(run, {
          kind: 'tool',
          toolName: delta.toolName,
          detail: delta.detail,
          status: delta.failed ? 'error' : 'done',
          startedAt: Date.now(),
          durationMs: delta.durationMs,
          turn: run.turnCount ?? 1,
        });
      }
      if (delta.failed) {
        const msg = delta.toolName ? `✗ ${delta.toolName} failed` : '✗ Tool failed';
        appendLog(s.logLines, msg);
      }
      s.currentTool = undefined;
      return;
    }
    case 'thinking': {
      s.state = 'running';
      appendThinkingDelta(run, delta.text, Date.now());
      return;
    }
    case 'text': {
      s.state = 'running';
      const lines = delta.text
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      const firstLine = lines[0] ?? '';
      if (firstLine) {
        s.summaryLine = firstLine.length > 120 ? `${firstLine.slice(0, 118)}…` : firstLine;
      }
      for (const line of lines) {
        appendLog(s.logLines, line);
      }
      s.finalResult = delta.text;
      appendTextDelta(run, delta.text, Date.now());
      return;
    }
    case 'result': {
      settleRunningSteps(s, delta.isError ? 'error' : 'done');
      if (delta.deniedActions && delta.deniedActions.length > 0) {
        s.deniedActions = delta.deniedActions;
        const deniedSummary = delta.deniedActions.slice(0, 3).join(', ');
        appendLog(s.logLines, `⚠ Permission denied: ${deniedSummary}`);
        appendStep(run, {
          kind: 'error',
          toolName: 'permission',
          detail: `Denied by permission policy: ${deniedSummary}`,
          status: 'error',
          startedAt: Date.now(),
          turn: run.turnCount ?? 1,
        });
      }
      if (delta.text) {
        s.finalResult = delta.text;
        const firstLine = delta.text.split('\n')[0]?.trim() ?? '';
        if (firstLine) {
          s.summaryLine = firstLine.length > 120 ? `${firstLine.slice(0, 118)}…` : firstLine;
        }
        appendLog(s.logLines, delta.isError ? `✗ ${firstLine}` : `✓ ${firstLine}`);
      }
      if (delta.isError) {
        s.state = 'error';
        s.error = delta.text || 'Worker reported an error';
        s.attentionPrompt = undefined;
      } else if (delta.deniedActions && delta.deniedActions.length > 0) {
        const deniedSummary = delta.deniedActions.slice(0, 3).join(', ');
        s.state = 'needs_attention';
        s.error = `Action denied by permission policy: ${deniedSummary}`;
        s.attentionPrompt = `Permission denied: ${deniedSummary}`;
        if (!delta.text) {
          s.summaryLine = s.error.slice(0, 120);
        }
      } else {
        s.state = 'completed';
        s.attentionPrompt = undefined;
      }
      s.currentTool = undefined;
      return;
    }
    case 'error': {
      settleRunningSteps(s, 'error');
      s.state = 'error';
      s.error = delta.message;
      s.attentionPrompt = undefined;
      s.summaryLine = delta.message.slice(0, 120);
      s.currentTool = undefined;
      appendLog(s.logLines, `✗ ${delta.message}`);
      appendStep(run, {
        kind: 'error',
        detail: delta.message.slice(0, 180),
        status: 'error',
        startedAt: Date.now(),
        turn: run.turnCount ?? 1,
      });
      return;
    }
  }
}

export type WorkerFinishListener = (snapshot: StructuredWorkerSnapshot) => void;
export type WorkerChangeListener = (snapshot: StructuredWorkerSnapshot) => void;

export interface WorkerBatchRelayEvent {
  batchId?: string;
  sessionId?: string;
  workspaceId?: string;
  ownerScopeId?: string;
  partialTimeout: boolean;
  completed: StructuredWorkerSnapshot[];
  stillRunning: StructuredWorkerSnapshot[];
}

export type WorkerBatchRelayListener = (event: WorkerBatchRelayEvent) => void;

interface BatchRelayState {
  pending: Map<string, StructuredWorkerSnapshot>;
  timer?: ReturnType<typeof setTimeout>;
}

export class StructuredWorkerManager {
  private readonly runs = new Map<string, ManagedStructuredRun>();
  private readonly finishListeners = new Set<WorkerFinishListener>();
  private readonly batchRelayListeners = new Set<WorkerBatchRelayListener>();
  private readonly changeListeners = new Set<WorkerChangeListener>();
  private readonly autoRelayCounts = new Map<string, number>();
  private readonly batchStates = new Map<string, BatchRelayState>();
  private batchPartialTimeoutMs = DEFAULT_BATCH_PARTIAL_TIMEOUT_MS;
  private persistPath: string | null = null;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private hookWatcher: WorkerHookWatcher | null = null;

  enablePersistence(filePath = DEFAULT_PERSIST_PATH): void {
    if (this.persistPath === filePath) return;
    this.persistPath = filePath;
    if (!existsSync(filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf-8')) as unknown;
      if (!Array.isArray(parsed)) return;
      const now = Date.now();
      for (const item of parsed) {
        if (!item || typeof item !== 'object') continue;
        const snap = item as StructuredWorkerSnapshot;
        if (typeof snap.ptySessionId !== 'string' || typeof snap.dispatchId !== 'string') continue;
        if (this.runs.has(snap.ptySessionId)) continue;
        const mode = snap.mode === 'terminal' ? 'terminal' : 'structured';
        const dangerousMode = snap.dangerousMode === true;
        const steps = Array.isArray(snap.steps)
          ? snap.steps.slice(-MAX_STEPS).map((step) => ({
              ...step,
              status: step.status === 'running' ? ('done' as const) : step.status,
            }))
          : undefined;
        const restoredStepSeq =
          typeof snap.stepSeq === 'number' && Number.isFinite(snap.stepSeq)
            ? snap.stepSeq
            : (steps?.length ?? 0);
        // Any run that was active or waiting on a live PTY before a host restart is no longer alive.
        const staleLive =
          ACTIVE_STATES.has(snap.state) ||
          (mode === 'terminal' && snap.state === 'idle' && snap.finishedAt === undefined);
        const normalized: StructuredWorkerSnapshot = {
          ...snap,
          mode,
          dangerousMode,
          resumable: isSnapshotResumable(snap),
          state: staleLive ? 'exited' : snap.state,
          finishedAt: staleLive ? (snap.finishedAt ?? snap.updatedAt ?? now) : snap.finishedAt,
          stepSeq: restoredStepSeq,
          logLines: Array.isArray(snap.logLines) ? snap.logLines.slice(-MAX_LOG_LINES) : [],
          ...(steps ? { steps } : {}),
        };
        this.runs.set(snap.ptySessionId, {
          snapshot: normalized,
          dangerousMode,
          env: normalized.workspaceId
            ? { PULSE_CANVAS_WORKSPACE_ID: normalized.workspaceId }
            : undefined,
          child: null,
          stderrTail: [],
          stepSeq: restoredStepSeq,
        });
      }
      this.pruneOldRuns();
    } catch {
      // Corrupt or unreadable snapshot cache should not block startup.
    }
  }

  ensureHookWatcher(): void {
    if (this.hookWatcher) return;
    this.hookWatcher = new WorkerHookWatcher((event) => this.applyHookEvent(event));
    this.hookWatcher.start();
  }

  private schedulePersist(): void {
    if (!this.persistPath || this.persistTimer) return;
    const targetPath = this.persistPath;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      try {
        const dir = dirname(targetPath);
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
        const list = Array.from(this.runs.values()).map((r) => r.snapshot);
        const tmp = `${targetPath}.tmp`;
        writeFileSync(tmp, JSON.stringify(list), 'utf-8');
        renameSync(tmp, targetPath);
      } catch {
        // Best-effort snapshot persistence.
      }
    }, 400);
    this.persistTimer.unref?.();
  }

  onDidFinish(listener: WorkerFinishListener): () => void {
    this.finishListeners.add(listener);
    return () => {
      this.finishListeners.delete(listener);
    };
  }

  onDidRelayBatch(listener: WorkerBatchRelayListener): () => void {
    this.batchRelayListeners.add(listener);
    return () => {
      this.batchRelayListeners.delete(listener);
    };
  }

  setBatchPartialTimeoutMs(ms: number): void {
    if (Number.isFinite(ms) && ms > 0) this.batchPartialTimeoutMs = ms;
  }

  onDidChange(listener: WorkerChangeListener): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  /** Reset consecutive auto-relay counter whenever a real human user turn starts. */
  resetAutoRelayCount(sessionKey: string): void {
    if (sessionKey) this.autoRelayCounts.delete(sessionKey);
  }

  /** Consume one auto-relay slot for a session; returns false once the anti-loop cap is reached. */
  consumeAutoRelayBudget(sessionKey: string, maxConsecutive = 5): boolean {
    if (!sessionKey) return false;
    const next = (this.autoRelayCounts.get(sessionKey) ?? 0) + 1;
    if (next > maxConsecutive) return false;
    this.autoRelayCounts.set(sessionKey, next);
    return true;
  }

  private emitChanged(snapshot: StructuredWorkerSnapshot): void {
    snapshot.updatedAt = Date.now();
    this.schedulePersist();
    if (this.changeListeners.size === 0) return;
    const copy = cloneSnapshot(snapshot);
    for (const listener of this.changeListeners) {
      try {
        listener(copy);
      } catch {
        // Never let a subscriber error break worker lifecycle.
      }
    }
  }

  private dispatchBatchEvent(event: WorkerBatchRelayEvent): void {
    for (const listener of this.batchRelayListeners) {
      try {
        listener(event);
      } catch {
        // Never let a subscriber error break worker lifecycle cleanup.
      }
    }
  }

  private activeBatchSiblings(batchId: string): StructuredWorkerSnapshot[] {
    const active: StructuredWorkerSnapshot[] = [];
    for (const run of this.runs.values()) {
      const s = run.snapshot;
      if (s.batchId !== batchId) continue;
      if (s.notifyOnComplete === false || s.controlOwner === 'user') continue;
      if (ACTIVE_STATES.has(s.state)) {
        active.push(cloneSnapshot(s));
      }
    }
    return active;
  }

  private flushBatch(batchId: string, partialTimeout: boolean): void {
    const batch = this.batchStates.get(batchId);
    if (!batch) return;
    if (batch.timer) {
      clearTimeout(batch.timer);
      batch.timer = undefined;
    }
    const completed = Array.from(batch.pending.values());
    batch.pending.clear();
    const stillRunning = this.activeBatchSiblings(batchId);
    if (stillRunning.length === 0) {
      this.batchStates.delete(batchId);
    }
    if (completed.length === 0) return;
    const anchor = completed[0];
    this.dispatchBatchEvent({
      batchId,
      sessionId: anchor.sessionId,
      workspaceId: anchor.workspaceId,
      ownerScopeId: anchor.ownerScopeId,
      partialTimeout: partialTimeout && stillRunning.length > 0,
      completed,
      stillRunning,
    });
  }

  private maybeFlushBatch(batchId?: string): void {
    if (!batchId || !this.batchStates.has(batchId)) return;
    if (this.activeBatchSiblings(batchId).length === 0) {
      this.flushBatch(batchId, false);
    }
  }

  private enqueueBatchRelay(snapshot: StructuredWorkerSnapshot): void {
    if (this.batchRelayListeners.size === 0) return;
    if (snapshot.controlOwner === 'user') return;
    const batchId = snapshot.batchId;
    if (!batchId) {
      this.dispatchBatchEvent({
        sessionId: snapshot.sessionId,
        workspaceId: snapshot.workspaceId,
        ownerScopeId: snapshot.ownerScopeId,
        partialTimeout: false,
        completed: [snapshot],
        stillRunning: [],
      });
      return;
    }
    let batch = this.batchStates.get(batchId);
    if (!batch) {
      batch = { pending: new Map() };
      this.batchStates.set(batchId, batch);
    }
    batch.pending.set(snapshot.ptySessionId, snapshot);
    const stillRunning = this.activeBatchSiblings(batchId);
    if (stillRunning.length === 0) {
      this.flushBatch(batchId, false);
      return;
    }
    if (!batch.timer) {
      batch.timer = setTimeout(() => {
        this.flushBatch(batchId, true);
      }, this.batchPartialTimeoutMs);
      batch.timer.unref?.();
    }
  }

  private emitFinished(snapshot: StructuredWorkerSnapshot): void {
    this.emitChanged(snapshot);
    if (snapshot.notifyOnComplete === false || snapshot.state === 'stopped') {
      return;
    }
    const copy = cloneSnapshot(snapshot);
    for (const listener of this.finishListeners) {
      try {
        listener(copy);
      } catch {
        // Never let a subscriber error break worker lifecycle cleanup.
      }
    }
    this.enqueueBatchRelay(copy);
  }

  private pruneOldRuns(): void {
    if (this.runs.size <= MAX_RETAINED_RUNS) return;
    for (const [key, run] of this.runs) {
      if (this.runs.size <= MAX_RETAINED_RUNS) break;
      const isLiveTerminal = run.snapshot.mode === 'terminal' && (
        run.snapshot.interactive ? run.snapshot.finishedAt === undefined : ACTIVE_STATES.has(run.snapshot.state)
      );
      if (run.child || isLiveTerminal) continue;
      this.runs.delete(key);
    }
  }

  private launchTurn(run: ManagedStructuredRun, prompt: string, resume: boolean): void {
    const s = run.snapshot;
    run.turnCount = (run.turnCount ?? 0) + 1;
    const spec = buildStructuredWorkerSpec({
      agentType: s.agentType,
      cliSessionId: s.cliSessionId,
      codexSessionId: s.codexSessionId,
      resume,
      dangerousMode: run.dangerousMode,
      commandOverride: run.commandOverride,
    });

    s.state = 'starting';
    s.model = undefined;
    s.finalResult = undefined;
    s.error = undefined;
    s.deniedActions = undefined;
    s.attentionPrompt = undefined;
    s.exitCode = undefined;
    s.finishedAt = undefined;
    s.currentTool = undefined;
    if (resume) {
      const turnNow = Date.now();
      s.turnStartedAt = turnNow;
      appendLog(s.logLines, `→ Follow-up: ${prompt.slice(0, 100)}`);
      appendStep(run, {
        kind: 'followup',
        detail: prompt.slice(0, 140),
        status: 'done',
        startedAt: turnNow,
        turn: run.turnCount,
      });
    }

    const child = spawn(spec.command, spec.args, {
      cwd: s.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...(run.env ?? {}) },
    });
    run.child = child;
    run.stderrTail = [];

    let stdoutRest = '';
    const clearTimer = () => {
      if (run.timer) {
        clearTimeout(run.timer);
        run.timer = undefined;
      }
    };

    run.timer = setTimeout(() => {
      if (run.child !== child) return;
      this.killChild(child);
      settleRunningSteps(s, 'error');
      s.state = 'error';
      s.error = 'Worker timed out';
      s.summaryLine = 'Worker timed out';
      s.finishedAt = Date.now();
      run.child = null;
      this.emitFinished(s);
    }, DEFAULT_RUN_TIMEOUT_MS);
    run.timer.unref?.();

    child.on('error', (err) => {
      if (run.child !== child) return;
      clearTimer();
      run.child = null;
      settleRunningSteps(s, 'error');
      const msg =
        (err as NodeJS.ErrnoException).code === 'ENOENT'
          ? `CLI "${spec.command}" is not installed or not on PATH`
          : `Failed to launch "${spec.command}": ${err.message}`;
      s.state = 'error';
      s.error = msg;
      s.summaryLine = msg;
      s.finishedAt = Date.now();
      appendLog(s.logLines, `✗ ${msg}`);
      this.emitFinished(s);
    });

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (run.child !== child) return;
      let changed = false;
      if (s.state === 'starting') {
        s.state = 'running';
        changed = true;
      }
      stdoutRest += chunk;
      let nl = stdoutRest.indexOf('\n');
      while (nl >= 0) {
        const line = stdoutRest.slice(0, nl);
        stdoutRest = stdoutRest.slice(nl + 1);
        for (const delta of parseStructuredWorkerJsonlLine(s.agentType, line)) {
          applyDelta(run, delta);
          changed = true;
        }
        nl = stdoutRest.indexOf('\n');
      }
      if (changed) this.emitChanged(s);
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      run.stderrTail.push(chunk);
      if (run.stderrTail.length > 16) run.stderrTail.shift();
    });

    const finalize = (code: number | null) => {
      if (run.child !== child) return;
      clearTimer();
      run.child = null;
      if (stdoutRest.trim()) {
        for (const delta of parseStructuredWorkerJsonlLine(s.agentType, stdoutRest)) {
          applyDelta(run, delta);
        }
        stdoutRest = '';
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      s.exitCode = code;
      s.finishedAt = Date.now();
      s.currentTool = undefined;
      s.resumable = isSnapshotResumable(s);
      if (s.state === 'stopped') {
        settleRunningSteps(s, 'done');
        this.emitChanged(s);
        return;
      }
      if (s.state === 'needs_attention') {
        settleRunningSteps(s, 'error');
        this.emitFinished(s);
        return;
      }
      if (s.state !== 'error') {
        if (code === 0 || s.state === 'completed') {
          settleRunningSteps(s, 'done');
          const nextFollowUp = run.pendingFollowUps?.shift();
          if (nextFollowUp) {
            this.launchTurn(run, nextFollowUp, isSnapshotResumable(s));
            this.emitChanged(s);
            return;
          }
          s.state = 'completed';
          if (!s.summaryLine) s.summaryLine = s.finalResult?.split('\n')[0]?.slice(0, 120) || 'Completed';
        } else {
          settleRunningSteps(s, 'error');
          const errTail = run.stderrTail.join('').trim().slice(-240);
          s.state = 'error';
          s.error = errTail || `Worker exited with code ${code ?? 'unknown'}`;
          s.summaryLine = s.error.slice(0, 120);
          appendLog(s.logLines, `✗ ${s.summaryLine}`);
        }
      } else {
        settleRunningSteps(s, 'error');
      }
      this.emitFinished(s);
    };

    // If a child spawned a background subprocess that inherits stdout/stderr,
    // `exit` fires immediately while `close` can hang indefinitely. Drain briefly
    // then finalize so the worker never stays stuck in `running`.
    child.on('exit', (code) => {
      if (run.child !== child) return;
      const grace = setTimeout(() => finalize(code), 300);
      grace.unref?.();
    });

    child.on('close', (code) => {
      finalize(code);
    });

    if (prompt) {
      const stdinPayload =
        s.agentType === 'agy'
          ? `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`
          : prompt;
      child.stdin?.write(stdinPayload);
    }
    child.stdin?.end();
  }

  private killChild(child: ChildProcess): void {
    try {
      child.kill('SIGTERM');
    } catch {
      /* ignore */
    }
    const force = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }, 2000);
    force.unref?.();
  }

  start(input: StartStructuredWorkerInput): StructuredWorkerSnapshot {
    const dangerousMode = Boolean(input.dangerousMode);
    const snapshot: StructuredWorkerSnapshot = {
      device: process.platform === 'darwin' ? 'Mac' : process.platform === 'win32' ? 'Windows' : process.platform,
      dispatchId: input.dispatchId,
      ptySessionId: input.ptySessionId,
      agentType: input.agentType,
      title: input.title,
      cwd: input.cwd,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      ...(input.batchId ? { batchId: input.batchId } : {}),
      controlOwner: 'router',
      notifyOnComplete: input.notifyOnComplete ?? true,
      mode: 'structured',
      state: 'starting',
      startedAt: Date.now(),
      cliSessionId: input.cliSessionId,
      codexSessionId: input.codexSessionId,
      dangerousMode,
      promptPreview: input.prompt.trim().slice(0, 400),
      stepCount: 0,
      stepSeq: 0,
      steps: [],
      summaryLine: '',
      logLines: [],
    };
    snapshot.resumable = isSnapshotResumable(snapshot);
    const run: ManagedStructuredRun = {
      snapshot,
      dangerousMode,
      commandOverride: input.commandOverride,
      env: input.env,
      child: null,
      stderrTail: [],
      turnCount: 0,
      stepSeq: 0,
    };
    this.runs.set(input.ptySessionId, run);
    this.pruneOldRuns();
    this.launchTurn(run, input.prompt, false);
    this.emitChanged(snapshot);
    return cloneSnapshot(snapshot);
  }

  private startCodexRolloutResolver(
    run: ManagedStructuredRun,
    marker: string,
    startedAtMs: number,
    codexHome?: string,
  ): void {
    clearCodexRolloutTimer(run);
    const deadline = Date.now() + CODEX_ROLLOUT_MAX_WAIT_MS;
    const tryResolve = (): boolean => {
      if (run.snapshot.state === 'stopped' || run.snapshot.finishedAt !== undefined || run.transcriptPath) {
        clearCodexRolloutTimer(run);
        return true;
      }
      const found = findCodexRolloutByMarker(marker, startedAtMs, codexHome);
      if (found) {
        clearCodexRolloutTimer(run);
        if (found.sessionId && !run.snapshot.codexSessionId) {
          run.snapshot.codexSessionId = found.sessionId;
          run.snapshot.resumable = isSnapshotResumable(run.snapshot);
        }
        this.attachTranscriptWatcher(run, found.rolloutPath);
        this.emitChanged(run.snapshot);
        return true;
      }
      if (Date.now() >= deadline) {
        clearCodexRolloutTimer(run);
        return true;
      }
      return false;
    };
    if (tryResolve()) return;
    run.codexRolloutTimer = setInterval(() => {
      tryResolve();
    }, CODEX_ROLLOUT_POLL_MS);
    run.codexRolloutTimer.unref?.();
  }

  private startAgyTranscriptResolver(
    run: ManagedStructuredRun,
    baseline: AgySessionBaseline | undefined,
    startedAtMs: number,
    cwd?: string,
  ): void {
    clearAgySessionTimer(run);
    const deadline = Date.now() + AGY_SESSION_MAX_WAIT_MS;
    let inFlight = false;
    const tryResolve = (): void => {
      if (inFlight) return;
      if (run.snapshot.state === 'stopped' || run.snapshot.finishedAt !== undefined || run.transcriptPath) {
        clearAgySessionTimer(run);
        return;
      }
      if (Date.now() >= deadline) {
        clearAgySessionTimer(run);
        return;
      }
      inFlight = true;
      void detectNewAgySession({
        baselineIds: baseline?.sessionIds ?? [],
        baselineLastConversationId: baseline?.lastConversationId,
        launchStartedAtMs: startedAtMs,
        cwd,
      })
        .then((result) => {
          if (run.snapshot.state === 'stopped' || run.snapshot.finishedAt !== undefined || run.transcriptPath) {
            clearAgySessionTimer(run);
            return;
          }
          if (result.ambiguous) {
            clearAgySessionTimer(run);
            return;
          }
          if (result.session?.id) {
            clearAgySessionTimer(run);
            if (!run.snapshot.cliSessionId) {
              run.snapshot.cliSessionId = result.session.id;
              run.snapshot.resumable = isSnapshotResumable(run.snapshot);
            }
            const transcriptPath = result.session.transcriptPath || getAgyTranscriptPath(result.session.id);
            this.attachTranscriptWatcher(run, transcriptPath);
            this.emitChanged(run.snapshot);
          }
        })
        .catch(() => {
          // Best-effort on-disk discovery; hooks remain primary when available.
        })
        .finally(() => {
          inFlight = false;
        });
    };
    tryResolve();
    run.agySessionTimer = setInterval(() => {
      tryResolve();
    }, AGY_SESSION_POLL_MS);
    run.agySessionTimer.unref?.();
  }

  /** Register a terminal-mode worker in the unified SSOT store so hooks and exit events keep it synced. */
  registerTerminalWorker(input: Omit<StartStructuredWorkerInput, 'prompt'> & {
    interactive?: boolean;
    prompt?: string;
    ownerScopeId?: string;
    codexSessionMarker?: string;
    codexHome?: string;
    agySessionBaseline?: AgySessionBaseline;
  }): StructuredWorkerSnapshot {
    this.ensureHookWatcher();
    const dangerousMode = Boolean(input.dangerousMode);
    const snapshot: StructuredWorkerSnapshot = {
      device: process.platform === 'darwin' ? 'Mac' : process.platform === 'win32' ? 'Windows' : process.platform,
      dispatchId: input.dispatchId,
      ptySessionId: input.ptySessionId,
      agentType: input.agentType,
      title: input.title,
      cwd: input.cwd,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      ...(input.batchId ? { batchId: input.batchId } : {}),
      controlOwner: 'router',
      notifyOnComplete: input.notifyOnComplete ?? false,
      ...(input.interactive ? {
        interactive: true,
        ownerScopeId: input.ownerScopeId,
        promptPreview: input.prompt?.slice(0, 400),
      } : {}),
      mode: 'terminal',
      state: 'running',
      startedAt: Date.now(),
      cliSessionId: input.cliSessionId,
      codexSessionId: input.codexSessionId,
      dangerousMode,
      stepCount: 0,
      stepSeq: 0,
      steps: [],
      summaryLine: '',
      logLines: [],
    };
    snapshot.resumable = isSnapshotResumable(snapshot);
    const run: ManagedStructuredRun = {
      snapshot,
      dangerousMode,
      commandOverride: input.commandOverride,
      env: input.env,
      child: null,
      stderrTail: [],
      takeoverConsumed: true,
      turnCount: 1,
      stepSeq: 0,
    };
    this.runs.set(input.ptySessionId, run);
    this.pruneOldRuns();
    this.emitChanged(snapshot);
    if (input.agentType === 'codex' && input.interactive && input.codexSessionMarker?.trim()) {
      this.startCodexRolloutResolver(run, input.codexSessionMarker.trim(), snapshot.startedAt, input.codexHome);
    } else if (input.agentType === 'agy' && input.interactive) {
      if (input.cliSessionId) {
        this.attachTranscriptWatcher(run, getAgyTranscriptPath(input.cliSessionId));
      } else if (input.agySessionBaseline) {
        this.startAgyTranscriptResolver(run, input.agySessionBaseline, snapshot.startedAt, input.cwd);
      }
    }
    return cloneSnapshot(snapshot);
  }

  has(ptySessionId: string): boolean {
    return this.runs.has(ptySessionId);
  }

  isRunning(ptySessionId: string): boolean {
    const run = this.runs.get(ptySessionId);
    if (!run) return false;
    return Boolean(run.child) || (run.snapshot.mode === 'terminal' && ACTIVE_STATES.has(run.snapshot.state));
  }

  getSnapshot(ptySessionId: string): StructuredWorkerSnapshot | null {
    const run = this.runs.get(ptySessionId);
    if (!run) return null;
    return cloneSnapshot(run.snapshot);
  }

  listSnapshots(filter?: { workspaceId?: string; sessionId?: string }): StructuredWorkerSnapshot[] {
    const out: StructuredWorkerSnapshot[] = [];
    for (const run of this.runs.values()) {
      if (filter?.workspaceId && run.snapshot.workspaceId !== filter.workspaceId) continue;
      if (filter?.sessionId && run.snapshot.sessionId !== filter.sessionId) continue;
      out.push(cloneSnapshot(run.snapshot));
    }
    return out;
  }

  getEncodedScrollback(ptySessionId: string, terminalTailText?: string | null): string | null {
    const run = this.runs.get(ptySessionId);
    if (!run) return null;
    if (run.transcriptPath && run.snapshot.state !== 'stopped' && run.snapshot.finishedAt === undefined) {
      this.attachTranscriptWatcher(run, run.transcriptPath);
      if (this.drainTranscriptFile(run, false)) {
        this.emitChanged(run.snapshot);
      }
    }
    const snap = cloneSnapshot(run.snapshot);
    if (snap.mode === 'terminal' && terminalTailText) {
      const cleaned = stripAnsiControlChars(terminalTailText)
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(-40);
      if (cleaned.length > 0) {
        snap.progressLines = snap.logLines;
        snap.logLines = cleaned;
      }
    }
    return encodeStructuredWorkerSnapshot(snap);
  }

  sendFollowUp(
    ptySessionId: string,
    text: string,
    origin: WorkerControlOwner = 'user',
  ): { ok: boolean; queued?: boolean; error?: string } {
    const run = this.runs.get(ptySessionId);
    if (!run) return { ok: false, error: `Structured worker not found: ${ptySessionId}` };
    if (run.snapshot.interactive) return { ok: false, error: 'The interactive Worker has exited' };
    const clean = text.trim();
    if (!clean) return { ok: false, error: 'Follow-up text is empty' };
    if (run.child) {
      run.pendingFollowUps ??= [];
      if (run.pendingFollowUps.length >= 5) {
        return { ok: false, error: 'Too many queued follow-up messages (max 5).' };
      }
      const prevOwner = run.snapshot.controlOwner;
      run.snapshot.controlOwner = origin;
      run.pendingFollowUps.push(clean);
      const preview = clean.split('\n')[0]?.slice(0, 100) ?? clean.slice(0, 100);
      appendLog(run.snapshot.logLines, `⏳ Queued follow-up: ${preview}`);
      this.emitChanged(run.snapshot);
      if (origin === 'user' && prevOwner !== 'user') {
        this.maybeFlushBatch(run.snapshot.batchId);
      }
      return { ok: true, queued: true };
    }
    const prevOwner = run.snapshot.controlOwner;
    run.snapshot.controlOwner = origin;
    run.snapshot.mode = 'structured';
    run.takeoverConsumed = false;
    this.launchTurn(run, clean, isSnapshotResumable(run.snapshot));
    this.emitChanged(run.snapshot);
    if (origin === 'user' && prevOwner !== 'user') {
      this.maybeFlushBatch(run.snapshot.batchId);
    }
    return { ok: true };
  }

  stop(ptySessionId: string, silent = false): boolean {
    const run = this.runs.get(ptySessionId);
    if (!run) return false;
    closeTranscriptWatcher(run);
    clearCodexRolloutTimer(run);
    clearAgySessionTimer(run);
    this.hookWatcher?.forget(ptySessionId, run.snapshot.dispatchId);
    if (run.pendingFollowUps) run.pendingFollowUps.length = 0;
    if (run.timer) {
      clearTimeout(run.timer);
      run.timer = undefined;
    }
    if (run.child) {
      const proc = run.child;
      run.child = null;
      this.killChild(proc);
    }
    if (!silent) {
      settleRunningSteps(run.snapshot, 'done');
      run.snapshot.state = 'stopped';
      run.snapshot.finishedAt = Date.now();
      run.snapshot.currentTool = undefined;
      run.snapshot.attentionPrompt = undefined;
      if (run.snapshot.mode === 'terminal') run.takeoverConsumed = false;
      appendLog(run.snapshot.logLines, '■ Stopped by user');
      this.emitChanged(run.snapshot);
      this.maybeFlushBatch(run.snapshot.batchId);
    }
    return true;
  }

  buildTakeoverCommand(ptySessionId: string, hooks?: PreparedWorkerPtyHooks): string | null {
    const run = this.runs.get(ptySessionId);
    if (!run || run.takeoverConsumed || run.snapshot.interactive) return null;
    const effectiveHooks =
      hooks ?? prepareWorkerPtyHooks(run.snapshot.agentType, run.snapshot.dispatchId, ptySessionId);
    const plan = planWorkerLaunchCommand({
      agentType: run.snapshot.agentType,
      cliSessionId: run.snapshot.cliSessionId,
      codexSessionId: run.snapshot.codexSessionId,
      resume: true,
      dangerousMode: run.dangerousMode,
      commandOverride: run.commandOverride,
      claudeSettingsFile: effectiveHooks.claudeSettingsFile,
      codexNotifyCommand: effectiveHooks.codexNotifyCommand,
    });
    return 'commandLine' in plan ? plan.commandLine : null;
  }

  /** Build a hooked takeover command and silently stop any in-flight structured child process. */
  prepareTakeover(ptySessionId: string): string | null {
    const cmd = this.buildTakeoverCommand(ptySessionId);
    if (cmd) this.stop(ptySessionId, true);
    return cmd;
  }

  markTakeoverConsumed(ptySessionId: string): void {
    const run = this.runs.get(ptySessionId);
    if (!run) return;
    this.ensureHookWatcher();
    settleRunningSteps(run.snapshot, 'done');
    const prevOwner = run.snapshot.controlOwner;
    run.takeoverConsumed = true;
    run.snapshot.controlOwner = 'user';
    run.snapshot.mode = 'terminal';
    run.snapshot.state = 'running';
    run.snapshot.finishedAt = undefined;
    run.snapshot.currentTool = undefined;
    run.snapshot.attentionPrompt = undefined;
    appendLog(run.snapshot.logLines, '→ Switched to interactive terminal');
    appendStep(run, {
      kind: 'note',
      detail: 'Switched to interactive terminal',
      status: 'done',
      startedAt: Date.now(),
      turn: run.turnCount ?? 1,
    });
    this.emitChanged(run.snapshot);
    if (prevOwner !== 'user') {
      this.maybeFlushBatch(run.snapshot.batchId);
    }
  }

  private drainTranscriptFile(run: ManagedStructuredRun, emit: boolean): boolean {
    const filePath = run.transcriptPath;
    if (!filePath || !existsSync(filePath)) return false;
    const prevOffset = run.transcriptOffset ?? 0;
    const read = readAppendedFileLines(filePath, prevOffset);
    if (!read) return false;
    run.transcriptOffset = read.nextOffset;
    let changed = false;
    const now = Date.now();
    for (const line of read.lines) {
      for (const delta of parseWorkerTranscriptJsonlLine(run.snapshot.agentType, line)) {
        if (delta.kind === 'thinking') {
          if (appendThinkingDelta(run, delta.text, now)) changed = true;
        } else if (delta.kind === 'text') {
          if (appendTextDelta(run, delta.text, now)) {
            changed = true;
            const firstLine = delta.text.split('\n')[0]?.trim() ?? '';
            if (firstLine) {
              run.snapshot.summaryLine =
                firstLine.length > 120 ? `${firstLine.slice(0, 118)}…` : firstLine;
            }
            run.snapshot.finalResult = delta.text.slice(0, 8192);
          }
        } else if (delta.kind === 'tool_start' || delta.kind === 'tool_end') {
          applyDelta(run, delta);
          changed = true;
        }
      }
    }
    if (changed && emit) {
      this.emitChanged(run.snapshot);
    }
    return changed;
  }

  private attachTranscriptWatcher(run: ManagedStructuredRun, transcriptPath: string): void {
    if (!transcriptPath) return;
    if (run.transcriptPath !== transcriptPath) {
      closeTranscriptWatcher(run);
      run.transcriptPath = transcriptPath;
      run.transcriptOffset = 0;
    }
    const startWatch = (): boolean => {
      if (run.transcriptWatcher || !existsSync(transcriptPath)) return Boolean(run.transcriptWatcher);
      if (run.transcriptRetryTimer) {
        clearInterval(run.transcriptRetryTimer);
        run.transcriptRetryTimer = undefined;
      }
      try {
        const watcher = watch(transcriptPath, () => {
          if (run.snapshot.state === 'stopped' || run.snapshot.finishedAt !== undefined) return;
          this.drainTranscriptFile(run, true);
        });
        watcher.unref?.();
        run.transcriptWatcher = watcher;
        return true;
      } catch {
        // Best-effort live watcher; hook events and polls still trigger drains.
        return false;
      }
    };
    if (!startWatch() && !run.transcriptRetryTimer) {
      const deadline = Date.now() + TRANSCRIPT_WAIT_MAX_MS;
      run.transcriptRetryTimer = setInterval(() => {
        if (
          run.snapshot.state === 'stopped' ||
          run.snapshot.finishedAt !== undefined ||
          run.transcriptPath !== transcriptPath ||
          Date.now() >= deadline
        ) {
          if (run.transcriptRetryTimer) {
            clearInterval(run.transcriptRetryTimer);
            run.transcriptRetryTimer = undefined;
          }
          return;
        }
        if (startWatch()) {
          this.drainTranscriptFile(run, true);
        }
      }, TRANSCRIPT_WAIT_POLL_MS);
      run.transcriptRetryTimer.unref?.();
    }
    this.drainTranscriptFile(run, false);
  }

  /** Apply a turn-level or tool-level status update reported by a lightweight PTY hook. */
  applyHookEvent(event: WorkerHookStatusEvent): void {
    const run = this.runs.get(event.ptySessionId);
    if (!run || run.snapshot.dispatchId !== event.dispatchId ||
        run.snapshot.state === 'stopped' || run.snapshot.finishedAt !== undefined) return;
    const s = run.snapshot;
    if (event.toolEvent) {
      if (event.codexSessionId && s.agentType === 'codex') {
        s.codexSessionId = event.codexSessionId;
        s.resumable = isSnapshotResumable(s);
      }
      if (event.cliSessionId && (s.agentType === 'agy' || s.agentType === 'claude-code')) {
        s.cliSessionId = event.cliSessionId;
        s.resumable = isSnapshotResumable(s);
      }
      const effectiveTranscriptPath =
        event.transcriptPath ||
        (s.agentType === 'agy' && s.cliSessionId && !run.transcriptPath
          ? getAgyTranscriptPath(s.cliSessionId)
          : undefined);
      if (effectiveTranscriptPath) {
        clearAgySessionTimer(run);
        this.attachTranscriptWatcher(run, effectiveTranscriptPath);
      }
      const te = event.toolEvent;
      if (te.phase === 'start') {
        s.state = 'running';
        s.finishedAt = undefined;
        s.attentionPrompt = undefined;
        s.currentTool = te.toolName;
        const step = appendStep(run, {
          kind: 'tool',
          toolName: te.toolName,
          detail: te.detail,
          status: 'running',
          startedAt: event.ts,
          turn: run.turnCount ?? 1,
        });
        if (te.toolId) {
          if (!run.activeToolSteps) run.activeToolSteps = new Map();
          run.activeToolSteps.set(te.toolId, step.id);
        }
      } else {
        const steps = s.steps ?? [];
        const matchedId = te.toolId ? run.activeToolSteps?.get(te.toolId) : undefined;
        if (te.toolId) run.activeToolSteps?.delete(te.toolId);
        let step = matchedId ? steps.find((item) => item.id === matchedId) : undefined;
        if (!step) {
          for (let i = steps.length - 1; i >= 0; i--) {
            if (steps[i].kind === 'tool' && steps[i].status === 'running' && steps[i].toolName === te.toolName) {
              step = steps[i];
              break;
            }
          }
        }
        const status = te.error ? ('error' as const) : ('done' as const);
        if (step) {
          step.status = status;
          if (step.startedAt) step.durationMs = Math.max(0, event.ts - step.startedAt);
          if (te.error) step.detail = step.detail ? `${step.detail} (${te.error})` : te.error;
        } else {
          appendStep(run, {
            kind: 'tool',
            toolName: te.toolName,
            detail: te.error ? (te.detail ? `${te.detail} (${te.error})` : te.error) : te.detail,
            status,
            startedAt: event.ts,
            turn: run.turnCount ?? 1,
          });
        }
        if (s.currentTool === te.toolName) s.currentTool = undefined;
      }
      this.emitChanged(s);
      return;
    }
    // fs.watch may deliver multiple notifications for the same state-file write.
    // Identical text on a later turn is still a separate event.
    const prev = run.lastHook;
    if (prev && event.ts < prev.ts) return;
    if (
      prev &&
      event.state === prev.state &&
      event.codexSessionId === prev.codexSessionId &&
      event.cliSessionId === prev.cliSessionId
    ) {
      if (event.turnId && prev.turnId === event.turnId) return;
      if (
        event.ts === prev.ts &&
        event.summaryLine === prev.summaryLine &&
        event.attentionPrompt === prev.attentionPrompt &&
        event.prompt === prev.prompt &&
        event.reply === prev.reply &&
        event.turnId === prev.turnId
      ) {
        return;
      }
    }
    const prevState = s.state;
    run.lastHook = event;
    if (event.codexSessionId && s.agentType === 'codex') {
      s.codexSessionId = event.codexSessionId;
      s.resumable = isSnapshotResumable(s);
    }
    if (event.cliSessionId && (s.agentType === 'agy' || s.agentType === 'claude-code')) {
      s.cliSessionId = event.cliSessionId;
      s.resumable = isSnapshotResumable(s);
    }
    const rawPrompt = s.interactive ? event.prompt?.replace(/\s*<!--\s*pulse-session:[^>]+-->\s*$/, '').trim() : '';
    let addedUserPrompt = false;
    if (rawPrompt) {
      const lastUser = [...(s.steps ?? [])].reverse().find((step) => step.speaker === 'user');
      const initial = !lastUser && s.promptPreview === rawPrompt.slice(0, 400);
      const submitted = lastUser?.detail === rawPrompt;
      if (!initial && !submitted) {
        run.turnCount = (run.turnCount ?? 1) + 1;
        addedUserPrompt = true;
        s.turnStartedAt = event.ts || Date.now();
        appendStep(run, {
          kind: 'followup',
          speaker: 'user',
          detail: rawPrompt,
          status: 'done',
          startedAt: event.ts,
          turn: run.turnCount,
        });
      }
    }
    const effectiveTranscriptPath =
      event.transcriptPath ||
      (s.agentType === 'agy' && s.cliSessionId && !run.transcriptPath
        ? getAgyTranscriptPath(s.cliSessionId)
        : undefined);
    if (effectiveTranscriptPath) {
      clearAgySessionTimer(run);
      this.attachTranscriptWatcher(run, effectiveTranscriptPath);
    } else if (run.transcriptPath) {
      this.drainTranscriptFile(run, false);
    }
    s.state = event.state;
    if (event.state === 'needs_attention') {
      const promptText = event.attentionPrompt?.trim() || event.summaryLine?.trim();
      if (promptText) s.attentionPrompt = promptText.slice(0, 400);
    } else {
      s.attentionPrompt = undefined;
    }
    if (event.state === 'idle' || event.state === 'error') {
      settleRunningSteps(s, event.state === 'error' ? 'error' : 'done');
      s.currentTool = undefined;
      run.activeToolSteps?.clear();
    }
    const reply = s.interactive && event.state === 'idle' ? event.reply?.trim() : undefined;
    if (reply) {
      s.finalResult = reply.slice(0, 8192);
      const lastStep = s.steps?.at(-1);
      const alreadyRecorded =
        lastStep?.speaker === 'assistant' &&
        (lastStep.detail?.trim() === s.finalResult.trim() ||
          lastStep.detail?.trim().endsWith(s.finalResult.trim()));
      if (!alreadyRecorded) {
        appendStep(run, {
          kind: 'note',
          speaker: 'assistant',
          status: 'done',
          detail: s.finalResult,
          startedAt: event.ts,
          turn: run.turnCount ?? 1,
        });
      }
    }
    if (event.summaryLine) {
      s.summaryLine = event.summaryLine;
      appendLog(s.logLines, event.summaryLine);
      if (!reply) {
        appendStep(run, {
          kind: event.state === 'error' ? 'error' : 'note',
          detail: event.summaryLine,
          status: event.state === 'error' ? 'error' : 'done',
          startedAt: event.ts || Date.now(),
          turn: run.turnCount ?? 1,
        });
      }
    }
    if (event.state === 'running') {
      s.finishedAt = undefined;
      if (prevState === 'idle' && !addedUserPrompt) {
        s.turnStartedAt = event.ts || Date.now();
      }
    }
    const shouldFinish =
      Boolean(s.notifyOnComplete) &&
      (event.state === 'error' ||
        Boolean(reply) ||
        (Boolean(s.interactive) && event.state === 'idle' && (prevState !== 'idle' || addedUserPrompt)));
    if (shouldFinish) this.emitFinished(s);
    else this.emitChanged(s);
  }

  /** Explicitly set who currently drives a worker (`router` or `user`). */
  setControlOwner(ptySessionId: string, owner: WorkerControlOwner): void {
    const run = this.runs.get(ptySessionId);
    if (!run || run.snapshot.controlOwner === owner) return;
    run.snapshot.controlOwner = owner;
    this.emitChanged(run.snapshot);
    if (owner === 'user') {
      this.maybeFlushBatch(run.snapshot.batchId);
    }
  }

  /** Rebind a worker to a new Router batch (e.g. on `worker_send`), evicting any stale entry from the old batch. */
  rebindBatch(ptySessionId: string, batchId?: string): void {
    const run = this.runs.get(ptySessionId);
    if (!run) return;
    const oldBatchId = run.snapshot.batchId;
    if (oldBatchId === batchId) return;
    if (oldBatchId) {
      const oldBatch = this.batchStates.get(oldBatchId);
      if (oldBatch) {
        oldBatch.pending.delete(ptySessionId);
      }
    }
    run.snapshot.batchId = batchId;
    this.emitChanged(run.snapshot);
    if (oldBatchId) {
      this.maybeFlushBatch(oldBatchId);
    }
  }

  /** Only record explicit chat submissions. Raw terminal keystrokes can include secrets. */
  recordTerminalFollowUp(
    ptySessionId: string,
    text: string,
    origin: WorkerControlOwner = 'user',
  ): void {
    const run = this.runs.get(ptySessionId);
    if (!run?.snapshot.interactive || run.snapshot.finishedAt !== undefined || !text.trim()) return;
    const prevOwner = run.snapshot.controlOwner;
    const turnNow = Date.now();
    run.snapshot.controlOwner = origin;
    run.snapshot.turnStartedAt = turnNow;
    run.turnCount = (run.turnCount ?? 1) + 1;
    appendStep(run, {
      kind: 'followup',
      speaker: 'user',
      detail: text.trim().slice(0, 4096),
      startedAt: turnNow,
      status: 'done',
      turn: run.turnCount,
    });
    this.emitChanged(run.snapshot);
    if (origin === 'user' && prevOwner !== 'user') {
      this.maybeFlushBatch(run.snapshot.batchId);
    }
  }

  /** Transition a terminal worker out of `needs_attention` after a permission approval without changing controlOwner. */
  markTerminalApproval(ptySessionId: string): void {
    const run = this.runs.get(ptySessionId);
    if (!run || run.snapshot.mode !== 'terminal') return;
    let changed = false;
    if (run.snapshot.state === 'needs_attention') {
      run.snapshot.state = 'running';
      run.snapshot.finishedAt = undefined;
      changed = true;
    }
    if (run.snapshot.attentionPrompt !== undefined) {
      run.snapshot.attentionPrompt = undefined;
      changed = true;
    }
    if (changed) this.emitChanged(run.snapshot);
  }

  /** Reset an exited/stopped terminal worker back to running after in-place PTY `--resume` respawn. */
  markTerminalResumed(ptySessionId: string, origin: WorkerControlOwner = 'router'): void {
    const run = this.runs.get(ptySessionId);
    if (!run) return;
    this.ensureHookWatcher();
    const s = run.snapshot;
    s.mode = 'terminal';
    s.state = 'running';
    s.controlOwner = origin;
    s.finishedAt = undefined;
    s.exitCode = undefined;
    s.currentTool = undefined;
    s.attentionPrompt = undefined;
    s.error = undefined;
    run.takeoverConsumed = true;
    if (run.transcriptPath) {
      this.attachTranscriptWatcher(run, run.transcriptPath);
    }
    this.emitChanged(s);
  }

  /** Flip an idle/waiting terminal worker back to running when input is submitted in PTY. */
  markTerminalInput(
    ptySessionId: string,
    data: string,
    origin: WorkerControlOwner = 'user',
    kind: 'followup' | 'approval' = 'followup',
  ): void {
    if (kind === 'approval') {
      this.markTerminalApproval(ptySessionId);
      return;
    }
    if (!data.includes('\r') && !data.includes('\n')) return;
    const run = this.runs.get(ptySessionId);
    if (!run || run.snapshot.mode !== 'terminal') return;
    let changed = false;
    const prevOwner = run.snapshot.controlOwner;
    if (run.snapshot.interactive && run.snapshot.controlOwner !== origin) {
      run.snapshot.controlOwner = origin;
      changed = true;
    }
    if (run.snapshot.state === 'idle' || run.snapshot.state === 'needs_attention') {
      run.snapshot.state = 'running';
      run.snapshot.finishedAt = undefined;
      run.snapshot.attentionPrompt = undefined;
      changed = true;
    }
    if (changed) this.emitChanged(run.snapshot);
    if (origin === 'user' && prevOwner !== 'user') {
      this.maybeFlushBatch(run.snapshot.batchId);
    }
  }

  /** Record PTY process exit so terminal workers settle cleanly and can resume in structured mode later. */
  markTerminalExited(ptySessionId: string, exitCode: number | null): void {
    const run = this.runs.get(ptySessionId);
    if (!run || run.snapshot.mode !== 'terminal') return;
    closeTranscriptWatcher(run);
    clearCodexRolloutTimer(run);
    clearAgySessionTimer(run);
    this.hookWatcher?.forget(ptySessionId, run.snapshot.dispatchId);
    const s = run.snapshot;
    settleRunningSteps(s, exitCode === 0 ? 'done' : 'error');
    s.exitCode = exitCode;
    s.finishedAt = Date.now();
    s.currentTool = undefined;
    s.attentionPrompt = undefined;
    s.resumable = isSnapshotResumable(s);
    run.takeoverConsumed = false;
    if (s.state !== 'stopped' && s.state !== 'error') {
      s.state = exitCode === 0 ? 'completed' : 'exited';
    }
    cleanupWorkerHookFiles(s.dispatchId);
    if (exitCode !== 0 && s.state !== 'stopped' && s.notifyOnComplete) {
      this.emitFinished(s);
      return;
    }
    this.emitChanged(s);
    this.maybeFlushBatch(s.batchId);
  }
}

export function createStructuredWorkerManager(): StructuredWorkerManager {
  return new StructuredWorkerManager();
}

export const sharedStructuredWorkerManager = createStructuredWorkerManager();
