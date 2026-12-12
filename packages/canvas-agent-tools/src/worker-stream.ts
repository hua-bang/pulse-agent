import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  buildStructuredWorkerSpec,
  encodeStructuredWorkerSnapshot,
  parseStructuredWorkerJsonlLine,
  planWorkerLaunchCommand,
  stripAnsiControlChars,
  type StructuredWorkerDelta,
  type StructuredWorkerSnapshot,
  type WorkerAgentType,
} from './worker-dispatch.js';
import {
  cleanupWorkerHookFiles,
  prepareWorkerPtyHooks,
  WorkerHookWatcher,
  type PreparedWorkerPtyHooks,
  type WorkerHookStatusEvent,
} from './worker-hooks.js';

const MAX_LOG_LINES = 80;
const MAX_RETAINED_RUNS = 40;
const DEFAULT_RUN_TIMEOUT_MS = 15 * 60_000;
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
    case 'model':
      s.model = delta.model;
      return;
    case 'session':
      if (s.agentType === 'claude-code' || s.agentType === 'agy') s.cliSessionId = delta.sessionId;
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
export type WorkerChangeListener = (snapshot: StructuredWorkerSnapshot) => void;

export class StructuredWorkerManager {
  private readonly runs = new Map<string, ManagedStructuredRun>();
  private readonly finishListeners = new Set<WorkerFinishListener>();
  private readonly changeListeners = new Set<WorkerChangeListener>();
  private readonly autoRelayCounts = new Map<string, number>();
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
        // Any run that was active before a host restart is no longer alive.
        const normalized: StructuredWorkerSnapshot = {
          ...snap,
          mode: snap.mode === 'terminal' ? 'terminal' : 'structured',
          state: ACTIVE_STATES.has(snap.state) ? 'exited' : snap.state,
          finishedAt: ACTIVE_STATES.has(snap.state) ? (snap.finishedAt ?? snap.updatedAt ?? now) : snap.finishedAt,
          logLines: Array.isArray(snap.logLines) ? snap.logLines.slice(-MAX_LOG_LINES) : [],
        };
        this.runs.set(snap.ptySessionId, {
          snapshot: normalized,
          dangerousMode: false,
          env: normalized.workspaceId
            ? { PULSE_CANVAS_WORKSPACE_ID: normalized.workspaceId }
            : undefined,
          child: null,
          stderrTail: [],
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
    const copy: StructuredWorkerSnapshot = { ...snapshot, logLines: [...snapshot.logLines] };
    for (const listener of this.changeListeners) {
      try {
        listener(copy);
      } catch {
        // Never let a subscriber error break worker lifecycle.
      }
    }
  }

  private emitFinished(snapshot: StructuredWorkerSnapshot): void {
    this.emitChanged(snapshot);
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
    if (this.runs.size <= MAX_RETAINED_RUNS) return;
    for (const [key, run] of this.runs) {
      if (this.runs.size <= MAX_RETAINED_RUNS) break;
      const isLiveTerminal = run.snapshot.mode === 'terminal' && ACTIVE_STATES.has(run.snapshot.state);
      if (run.child || isLiveTerminal) continue;
      this.runs.delete(key);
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
    s.model = undefined;
    s.finalResult = undefined;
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
      if (s.state === 'stopped') {
        this.emitChanged(s);
        return;
      }
      if (s.state !== 'error') {
        if (code === 0 || s.state === 'completed') {
          const nextFollowUp = run.pendingFollowUps?.shift();
          if (nextFollowUp) {
            const canResume =
              ((s.agentType === 'claude-code' || s.agentType === 'agy') && Boolean(s.cliSessionId)) ||
              (s.agentType === 'codex' && Boolean(s.codexSessionId));
            this.launchTurn(run, nextFollowUp, canResume);
            this.emitChanged(s);
            return;
          }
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
    const snapshot: StructuredWorkerSnapshot = {
      device: process.platform === 'darwin' ? 'Mac' : process.platform === 'win32' ? 'Windows' : process.platform,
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
    this.emitChanged(snapshot);
    return { ...snapshot, logLines: [...snapshot.logLines] };
  }

  /** Register a terminal-mode worker in the unified SSOT store so hooks and exit events keep it synced. */
  registerTerminalWorker(input: Omit<StartStructuredWorkerInput, 'prompt'>): StructuredWorkerSnapshot {
    this.ensureHookWatcher();
    const snapshot: StructuredWorkerSnapshot = {
      device: process.platform === 'darwin' ? 'Mac' : process.platform === 'win32' ? 'Windows' : process.platform,
      dispatchId: input.dispatchId,
      ptySessionId: input.ptySessionId,
      agentType: input.agentType,
      title: input.title,
      cwd: input.cwd,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      notifyOnComplete: input.notifyOnComplete ?? false,
      mode: 'terminal',
      state: 'running',
      startedAt: Date.now(),
      cliSessionId: input.cliSessionId,
      codexSessionId: input.codexSessionId,
      stepCount: 0,
      summaryLine: '',
      logLines: [],
    };
    this.runs.set(input.ptySessionId, {
      snapshot,
      dangerousMode: Boolean(input.dangerousMode),
      commandOverride: input.commandOverride,
      env: input.env,
      child: null,
      stderrTail: [],
      takeoverConsumed: true,
    });
    this.pruneOldRuns();
    this.emitChanged(snapshot);
    return { ...snapshot, logLines: [...snapshot.logLines] };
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
    return { ...run.snapshot, logLines: [...run.snapshot.logLines] };
  }

  listSnapshots(filter?: { workspaceId?: string; sessionId?: string }): StructuredWorkerSnapshot[] {
    const out: StructuredWorkerSnapshot[] = [];
    for (const run of this.runs.values()) {
      if (filter?.workspaceId && run.snapshot.workspaceId !== filter.workspaceId) continue;
      if (filter?.sessionId && run.snapshot.sessionId !== filter.sessionId) continue;
      out.push({ ...run.snapshot, logLines: [...run.snapshot.logLines] });
    }
    return out;
  }

  getEncodedScrollback(ptySessionId: string, terminalTailText?: string | null): string | null {
    const snap = this.getSnapshot(ptySessionId);
    if (!snap) return null;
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

  sendFollowUp(ptySessionId: string, text: string): { ok: boolean; queued?: boolean; error?: string } {
    const run = this.runs.get(ptySessionId);
    if (!run) return { ok: false, error: `Structured worker not found: ${ptySessionId}` };
    const clean = text.trim();
    if (!clean) return { ok: false, error: 'Follow-up text is empty' };
    if (run.child) {
      run.pendingFollowUps ??= [];
      if (run.pendingFollowUps.length >= 5) {
        return { ok: false, error: 'Too many queued follow-up messages (max 5).' };
      }
      run.pendingFollowUps.push(clean);
      const preview = clean.split('\n')[0]?.slice(0, 100) ?? clean.slice(0, 100);
      appendLog(run.snapshot.logLines, `⏳ Queued follow-up: ${preview}`);
      this.emitChanged(run.snapshot);
      return { ok: true, queued: true };
    }
    run.snapshot.mode = 'structured';
    run.takeoverConsumed = false;
    const canResume =
      ((run.snapshot.agentType === 'claude-code' || run.snapshot.agentType === 'agy') &&
        Boolean(run.snapshot.cliSessionId)) ||
      (run.snapshot.agentType === 'codex' && Boolean(run.snapshot.codexSessionId));
    this.launchTurn(run, clean, canResume);
    this.emitChanged(run.snapshot);
    return { ok: true };
  }

  stop(ptySessionId: string, silent = false): boolean {
    const run = this.runs.get(ptySessionId);
    if (!run) return false;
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
      run.snapshot.state = 'stopped';
      run.snapshot.finishedAt = Date.now();
      run.snapshot.currentTool = undefined;
      if (run.snapshot.mode === 'terminal') run.takeoverConsumed = false;
      appendLog(run.snapshot.logLines, '■ Stopped by user');
      this.emitChanged(run.snapshot);
    }
    return true;
  }

  buildTakeoverCommand(ptySessionId: string, hooks?: PreparedWorkerPtyHooks): string | null {
    const run = this.runs.get(ptySessionId);
    if (!run || run.takeoverConsumed) return null;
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
    run.takeoverConsumed = true;
    run.snapshot.mode = 'terminal';
    run.snapshot.model = undefined;
    run.snapshot.state = 'running';
    run.snapshot.finishedAt = undefined;
    run.snapshot.currentTool = undefined;
    appendLog(run.snapshot.logLines, '→ Switched to interactive terminal');
    this.emitChanged(run.snapshot);
  }

  /** Apply a turn-level status update reported by a lightweight PTY hook. */
  applyHookEvent(event: WorkerHookStatusEvent): void {
    const run = this.runs.get(event.ptySessionId);
    if (!run || run.snapshot.state === 'stopped' || run.snapshot.finishedAt !== undefined) return;
    const s = run.snapshot;
    s.state = event.state;
    if (event.codexSessionId && s.agentType === 'codex') {
      s.codexSessionId = event.codexSessionId;
    }
    if (event.summaryLine) {
      s.summaryLine = event.summaryLine;
      appendLog(s.logLines, event.summaryLine);
    }
    if (event.state === 'running') {
      s.finishedAt = undefined;
    }
    this.emitChanged(s);
  }

  /** Flip an idle/waiting terminal worker back to running when the user submits input in PTY. */
  markTerminalInput(ptySessionId: string, data: string): void {
    if (!data.includes('\r') && !data.includes('\n')) return;
    const run = this.runs.get(ptySessionId);
    if (!run || run.snapshot.mode !== 'terminal') return;
    if (run.snapshot.state === 'idle' || run.snapshot.state === 'needs_attention') {
      run.snapshot.state = 'running';
      run.snapshot.finishedAt = undefined;
      this.emitChanged(run.snapshot);
    }
  }

  /** Record PTY process exit so terminal workers settle cleanly and can resume in structured mode later. */
  markTerminalExited(ptySessionId: string, exitCode: number | null): void {
    const run = this.runs.get(ptySessionId);
    if (!run || run.snapshot.mode !== 'terminal') return;
    const s = run.snapshot;
    s.exitCode = exitCode;
    s.finishedAt = Date.now();
    s.currentTool = undefined;
    run.takeoverConsumed = false;
    if (s.state !== 'stopped' && s.state !== 'error') {
      s.state = exitCode === 0 ? 'completed' : 'exited';
    }
    cleanupWorkerHookFiles(s.dispatchId);
    this.emitChanged(s);
  }
}

export function createStructuredWorkerManager(): StructuredWorkerManager {
  return new StructuredWorkerManager();
}

export const sharedStructuredWorkerManager = createStructuredWorkerManager();
