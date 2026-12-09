import { spawn, type ChildProcess } from 'node:child_process';
import {
  buildStructuredWorkerSpec,
  encodeStructuredWorkerSnapshot,
  parseStructuredWorkerJsonlLine,
  planWorkerLaunchCommand,
  type StructuredWorkerDelta,
  type StructuredWorkerSnapshot,
  type WorkerAgentType,
} from './worker-dispatch.js';

const MAX_LOG_LINES = 80;
const MAX_RETAINED_RUNS = 40;
const DEFAULT_RUN_TIMEOUT_MS = 15 * 60_000;

export interface StartStructuredWorkerInput {
  dispatchId: string;
  ptySessionId: string;
  agentType: WorkerAgentType;
  title: string;
  prompt: string;
  cwd: string;
  workspaceId?: string;
  sessionId?: string;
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
  takeoverConsumed?: boolean;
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

function applyDelta(run: ManagedStructuredRun, delta: StructuredWorkerDelta): void {
  const s = run.snapshot;
  switch (delta.kind) {
    case 'session':
      if (s.agentType === 'claude-code') s.cliSessionId = delta.sessionId;
      else s.codexSessionId = delta.sessionId;
      return;
    case 'tool_start': {
      s.state = 'running';
      s.stepCount += 1;
      const label = delta.detail ? `${delta.toolName}: ${delta.detail}` : delta.toolName;
      s.currentTool = label;
      s.summaryLine = `▶ ${label}`;
      appendLog(s.logLines, `▶ ${label}`);
      return;
    }
    case 'tool_end': {
      if (delta.failed) {
        const msg = delta.toolName ? `✗ ${delta.toolName} failed` : '✗ Tool failed';
        appendLog(s.logLines, msg);
      }
      s.currentTool = undefined;
      return;
    }
    case 'text': {
      s.state = 'running';
      const firstLine = delta.text.split('\n')[0]?.trim() ?? '';
      if (firstLine) {
        s.summaryLine = firstLine.length > 120 ? `${firstLine.slice(0, 118)}…` : firstLine;
        appendLog(s.logLines, firstLine);
      }
      s.finalResult = delta.text;
      return;
    }
    case 'result': {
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
      } else {
        s.state = 'completed';
      }
      s.currentTool = undefined;
      return;
    }
    case 'error': {
      s.state = 'error';
      s.error = delta.message;
      s.summaryLine = delta.message.slice(0, 120);
      s.currentTool = undefined;
      appendLog(s.logLines, `✗ ${delta.message}`);
      return;
    }
  }
}

export type WorkerFinishListener = (snapshot: StructuredWorkerSnapshot) => void;

export class StructuredWorkerManager {
  private readonly runs = new Map<string, ManagedStructuredRun>();
  private readonly finishListeners = new Set<WorkerFinishListener>();
  private readonly autoRelayCounts = new Map<string, number>();

  onDidFinish(listener: WorkerFinishListener): () => void {
    this.finishListeners.add(listener);
    return () => {
      this.finishListeners.delete(listener);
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

  private emitFinished(snapshot: StructuredWorkerSnapshot): void {
    if (snapshot.notifyOnComplete === false || snapshot.state === 'stopped') return;
    const copy: StructuredWorkerSnapshot = { ...snapshot, logLines: [...snapshot.logLines] };
    for (const listener of this.finishListeners) {
      try {
        listener(copy);
      } catch {
        // Never let a subscriber error break worker lifecycle cleanup.
      }
    }
  }

  private pruneOldRuns(): void {
    while (this.runs.size > MAX_RETAINED_RUNS) {
      const oldestKey = this.runs.keys().next().value;
      if (!oldestKey) break;
      const oldest = this.runs.get(oldestKey);
      if (oldest?.child) break;
      this.runs.delete(oldestKey);
    }
  }

  private launchTurn(run: ManagedStructuredRun, prompt: string, resume: boolean): void {
    const s = run.snapshot;
    const spec = buildStructuredWorkerSpec({
      agentType: s.agentType,
      cliSessionId: s.cliSessionId,
      codexSessionId: s.codexSessionId,
      resume,
      dangerousMode: run.dangerousMode,
      commandOverride: run.commandOverride,
    });

    s.state = 'starting';
    s.error = undefined;
    s.exitCode = undefined;
    s.finishedAt = undefined;
    s.currentTool = undefined;
    if (resume) {
      appendLog(s.logLines, `→ Follow-up: ${prompt.slice(0, 100)}`);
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
      if (s.state === 'starting') s.state = 'running';
      stdoutRest += chunk;
      let nl = stdoutRest.indexOf('\n');
      while (nl >= 0) {
        const line = stdoutRest.slice(0, nl);
        stdoutRest = stdoutRest.slice(nl + 1);
        for (const delta of parseStructuredWorkerJsonlLine(s.agentType, line)) {
          applyDelta(run, delta);
        }
        nl = stdoutRest.indexOf('\n');
      }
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
      if (s.state === 'stopped') return;
      if (s.state !== 'error') {
        if (code === 0 || s.state === 'completed') {
          s.state = 'completed';
          if (!s.summaryLine) s.summaryLine = s.finalResult?.split('\n')[0]?.slice(0, 120) || 'Completed';
        } else {
          const errTail = run.stderrTail.join('').trim().slice(-240);
          s.state = 'error';
          s.error = errTail || `Worker exited with code ${code ?? 'unknown'}`;
          s.summaryLine = s.error.slice(0, 120);
          appendLog(s.logLines, `✗ ${s.summaryLine}`);
        }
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

    if (prompt) child.stdin?.write(prompt);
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
    const snapshot: StructuredWorkerSnapshot = {
      dispatchId: input.dispatchId,
      ptySessionId: input.ptySessionId,
      agentType: input.agentType,
      title: input.title,
      cwd: input.cwd,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      notifyOnComplete: input.notifyOnComplete ?? true,
      mode: 'structured',
      state: 'starting',
      startedAt: Date.now(),
      cliSessionId: input.cliSessionId,
      codexSessionId: input.codexSessionId,
      stepCount: 0,
      summaryLine: '',
      logLines: [],
    };
    const run: ManagedStructuredRun = {
      snapshot,
      dangerousMode: Boolean(input.dangerousMode),
      commandOverride: input.commandOverride,
      env: input.env,
      child: null,
      stderrTail: [],
    };
    this.runs.set(input.ptySessionId, run);
    this.pruneOldRuns();
    this.launchTurn(run, input.prompt, false);
    return { ...snapshot, logLines: [...snapshot.logLines] };
  }

  has(ptySessionId: string): boolean {
    return this.runs.has(ptySessionId);
  }

  isRunning(ptySessionId: string): boolean {
    return Boolean(this.runs.get(ptySessionId)?.child);
  }

  getSnapshot(ptySessionId: string): StructuredWorkerSnapshot | null {
    const run = this.runs.get(ptySessionId);
    if (!run) return null;
    return { ...run.snapshot, logLines: [...run.snapshot.logLines] };
  }

  getEncodedScrollback(ptySessionId: string): string | null {
    const snap = this.getSnapshot(ptySessionId);
    return snap ? encodeStructuredWorkerSnapshot(snap) : null;
  }

  sendFollowUp(ptySessionId: string, text: string): { ok: boolean; error?: string } {
    const run = this.runs.get(ptySessionId);
    if (!run) return { ok: false, error: `Structured worker not found: ${ptySessionId}` };
    const clean = text.trim();
    if (!clean) return { ok: false, error: 'Follow-up text is empty' };
    if (run.child) {
      return { ok: false, error: 'Worker is still running its current turn; wait for completion or stop it first.' };
    }
    const canResume =
      (run.snapshot.agentType === 'claude-code' && Boolean(run.snapshot.cliSessionId)) ||
      (run.snapshot.agentType === 'codex' && Boolean(run.snapshot.codexSessionId));
    this.launchTurn(run, clean, canResume);
    return { ok: true };
  }

  stop(ptySessionId: string): boolean {
    const run = this.runs.get(ptySessionId);
    if (!run) return false;
    if (run.timer) {
      clearTimeout(run.timer);
      run.timer = undefined;
    }
    if (run.child) {
      const proc = run.child;
      run.child = null;
      this.killChild(proc);
    }
    run.snapshot.state = 'stopped';
    run.snapshot.finishedAt = Date.now();
    run.snapshot.currentTool = undefined;
    appendLog(run.snapshot.logLines, '■ Stopped by user');
    return true;
  }

  buildTakeoverCommand(ptySessionId: string): string | null {
    const run = this.runs.get(ptySessionId);
    if (!run || run.takeoverConsumed) return null;
    const plan = planWorkerLaunchCommand({
      agentType: run.snapshot.agentType,
      cliSessionId: run.snapshot.cliSessionId,
      codexSessionId: run.snapshot.codexSessionId,
      resume: true,
      dangerousMode: run.dangerousMode,
      commandOverride: run.commandOverride,
    });
    return 'commandLine' in plan ? plan.commandLine : null;
  }

  markTakeoverConsumed(ptySessionId: string): void {
    const run = this.runs.get(ptySessionId);
    if (run) run.takeoverConsumed = true;
  }
}

export function createStructuredWorkerManager(): StructuredWorkerManager {
  return new StructuredWorkerManager();
}

export const sharedStructuredWorkerManager = createStructuredWorkerManager();
