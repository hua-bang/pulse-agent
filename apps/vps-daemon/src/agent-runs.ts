import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ChatRoomContentBlock } from './chat-room.js';
import { writeSseFrame } from './auth.js';

/** Events kept per run for replay; a resume beyond this gets a snapshot. */
export const MAX_RUN_EVENTS = 4_000;
/** How long a finished run stays resumable. */
export const FINISHED_RUN_RETENTION_MS = 10 * 60_000;
const MAX_QUEUE_PER_SESSION = 50;
const KEEPALIVE_MS = 15_000;

export interface AgentRunEvent {
  seq: number;
  event: string;
  data: Record<string, unknown>;
}

export interface AgentRunTool {
  toolCallId: string;
  name: string;
  args?: Record<string, unknown>;
  inputStreaming?: boolean;
  status: 'running' | 'succeeded' | 'failed';
  result?: string;
  error?: string;
}

export type AgentRunStatus = 'queued' | 'running' | 'done';

export interface AgentRunInfo {
  runId: string;
  workspaceId: string;
  sessionId: string;
  clientId: string;
  senderName: string;
  prompt: string;
  status: AgentRunStatus;
  createdAt: number;
  startedAt?: number;
}

export interface AgentRunClarificationRequest {
  id: string;
  question: string;
  context?: string;
  kind?: 'clarification' | 'approval';
  defaultAnswer?: string;
  timeout?: number;
}

/** Full run state up to `seq`; sent when replay cannot cover a resume gap. */
export interface AgentRunSnapshot extends AgentRunInfo {
  seq: number;
  text: string;
  contentBlocks: ChatRoomContentBlock[];
  tools: AgentRunTool[];
  pendingClarification?: AgentRunClarificationRequest | null;
  complete?: Record<string, unknown>;
}

export interface AgentRunContext {
  readonly info: AgentRunInfo;
  readonly signal: AbortSignal;
  emit(
    event:
      | 'text_delta'
      | 'reasoning_delta'
      | 'tool_call'
      | 'tool_result'
      | 'tool_input_start'
      | 'tool_input_delta'
      | 'tool_input_end'
      | 'clarify_request'
      | 'clarify_resolved'
      | 'session',
    data: Record<string, unknown>,
  ): void;
  /** Suspend the tool until a connected client answers or the run aborts/times out. */
  requestClarification(request: AgentRunClarificationRequest): Promise<string>;
}

/** Runs the turn; returns the `complete` payload. */
export type AgentRunExecutor = (ctx: AgentRunContext) => Promise<Record<string, unknown>>;

interface PendingClarificationWait {
  request: AgentRunClarificationRequest;
  resolve: (answer: string) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface AgentRun {
  info: AgentRunInfo;
  execute: AgentRunExecutor;
  onQueuedCancel?: (reason: string) => void;
  controller: AbortController;
  events: AgentRunEvent[];
  lastSeq: number;
  text: string;
  contentBlocks: ChatRoomContentBlock[];
  tools: Map<string, AgentRunTool>;
  pendingClarification?: PendingClarificationWait | null;
  complete?: Record<string, unknown>;
  subscribers: Set<ServerResponse>;
}

export interface AgentRunHubOptions {
  /** Check the Desktop lease synchronously before taking ownership. */
  externalLeaseDelay?: (workspaceId: string, sessionId: string, initial?: AgentRunInfo) => number;
  onFinish?: (info: AgentRunInfo) => void;
  /** Called when a session's active run or queue changes. */
  onSessionChange?: (workspaceId: string, sessionId: string, active: AgentRunInfo | null, queue: AgentRunInfo[]) => void;
}

const sessionKey = (workspaceId: string, sessionId: string) => `${workspaceId}::${sessionId}`;

function frame(evt: AgentRunEvent): string {
  return `id: ${evt.seq}\nevent: ${evt.event}\ndata: ${JSON.stringify(evt.data)}\n\n`;
}

/**
 * Owns agent runs independently of any HTTP connection. Each run keeps an
 * ordered event log, so a client that drops its stream resumes from the last
 * `seq` it saw. Runs for one session execute one at a time in FIFO order; the
 * daemon starts the next queued run itself, so no client has to stay online.
 */
export class AgentRunHub {
  private readonly runs = new Map<string, AgentRun>();
  private readonly active = new Map<string, AgentRun>();
  private readonly queues = new Map<string, AgentRun[]>();
  private readonly leaseTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly retention = new Map<string, ReturnType<typeof setTimeout>>();
  private closed = false;
  private preserveDurableOnClose = false;

  constructor(private readonly options: AgentRunHubOptions = {}) {}

  /** Start the run now, or queue it behind the session's active run. */
  submit(
    info: Omit<AgentRunInfo, 'status' | 'createdAt'>,
    execute: AgentRunExecutor,
    onQueuedCancel?: (reason: string) => void,
  ): AgentRunInfo | { error: string } {
    if (this.closed) return { error: 'Daemon is shutting down.' };
    if (this.runs.has(info.runId)) return { error: `Run ${info.runId} already exists.` };
    const key = sessionKey(info.workspaceId, info.sessionId);
    const queue = this.queues.get(key) ?? [];
    if (queue.length >= MAX_QUEUE_PER_SESSION) {
      return { error: 'Too many queued messages for this conversation.' };
    }
    const run: AgentRun = {
      info: { ...info, status: 'queued', createdAt: Date.now() },
      execute,
      onQueuedCancel,
      controller: new AbortController(),
      events: [],
      lastSeq: 0,
      text: '',
      contentBlocks: [],
      tools: new Map(),
      subscribers: new Set(),
    };
    this.runs.set(info.runId, run);
    queue.push(run);
    this.queues.set(key, queue);
    if (queue.length > 1 || !this.dispatch(info.workspaceId, info.sessionId, true)) {
      this.record(run, 'queued', { runId: info.runId, position: queue.length });
      this.notify(info.workspaceId, info.sessionId);
    }
    return { ...run.info };
  }

  /** Recheck after release, expiry, or renewal. Only the head may start. */
  dispatch(workspaceId: string, sessionId: string, initial = false): boolean {
    const key = sessionKey(workspaceId, sessionId);
    if (this.closed || this.active.has(key)) return false;
    clearTimeout(this.leaseTimers.get(key));
    this.leaseTimers.delete(key);
    const queue = this.queues.get(key);
    if (!queue?.length) return false;
    const head = queue[0];
    const delay = this.options.externalLeaseDelay?.(workspaceId, sessionId, initial ? head.info : undefined);
    if (delay !== undefined && delay > 0) {
      const timer = setTimeout(() => this.dispatch(workspaceId, sessionId), delay);
      timer.unref();
      this.leaseTimers.set(key, timer);
      return false;
    }
    queue.shift();
    if (!queue.length) this.queues.delete(key);
    this.start(head);
    return true;
  }

  get(runId: string): AgentRunInfo | null {
    const run = this.runs.get(runId);
    return run ? { ...run.info } : null;
  }

  activeRun(workspaceId: string, sessionId: string): AgentRunInfo | null {
    const run = this.active.get(sessionKey(workspaceId, sessionId));
    return run ? { ...run.info } : null;
  }

  queued(workspaceId: string, sessionId: string): AgentRunInfo[] {
    return (this.queues.get(sessionKey(workspaceId, sessionId)) ?? []).map((run) => ({ ...run.info }));
  }

  /** All session IDs in `workspaceId` that currently have a running run. */
  activeSessions(workspaceId: string): string[] {
    const out: string[] = [];
    for (const run of this.active.values()) {
      if (run.info.workspaceId === workspaceId && run.info.status === 'running') {
        out.push(run.info.sessionId);
      }
    }
    return out;
  }

  attention(scopes: ReadonlyMap<string, string>, desktop: AgentRunSnapshot[] = []) {
    const active = Array.from(this.active.values(), (run) => ({
      ...run.info,
      pendingClarification: run.pendingClarification?.request,
    }));
    return [...active, ...desktop].flatMap((run) => {
      const workspaceId = scopes.get(run.workspaceId);
      if (!workspaceId || run.status !== 'running') return [];
      const request = run.pendingClarification;
      return [{
        workspaceId,
        sessionId: run.sessionId,
        runId: run.runId,
        title: run.prompt.trim().slice(0, 80),
        ...(request ? {
          requestId: request.id,
          kind: request.kind ?? 'clarification',
          question: request.question.slice(0, 160),
        } : {}),
      }];
    });
  }

  snapshot(runId: string): AgentRunSnapshot | null {
    const run = this.runs.get(runId);
    if (!run) return null;
    return {
      ...run.info,
      seq: run.lastSeq,
      text: run.text,
      contentBlocks: run.contentBlocks.map((block) => ({ ...block })),
      tools: [...run.tools.values()].map((tool) => ({ ...tool })),
      pendingClarification: run.pendingClarification ? { ...run.pendingClarification.request } : null,
      ...(run.complete ? { complete: { ...run.complete } } : {}),
    };
  }

  /** Deliver a user's answer to a pending clarification request on `runId`. */
  answerClarification(runId: string, requestId: string, answer: string): boolean {
    const run = this.runs.get(runId);
    const pending = run?.pendingClarification;
    if (!run || !pending || pending.request.id !== requestId) return false;
    run.pendingClarification = null;
    if (pending.timer) clearTimeout(pending.timer);
    this.record(run, 'clarify_resolved', { id: requestId });
    pending.resolve(answer);
    return true;
  }

  /** Abort the active run, or drop a queued one. Returns false when unknown or finished. */
  abort(runId: string): boolean {
    const run = this.runs.get(runId);
    if (!run || run.info.status === 'done') return false;
    if (run.info.status === 'running') {
      run.controller.abort();
      return true;
    }
    const key = sessionKey(run.info.workspaceId, run.info.sessionId);
    const queue = this.queues.get(key) ?? [];
    const index = queue.indexOf(run);
    if (index >= 0) queue.splice(index, 1);
    if (!queue.length) {
      this.queues.delete(key);
      clearTimeout(this.leaseTimers.get(key));
      this.leaseTimers.delete(key);
    }
    this.finish(run, { ok: false, stopped: true, runId, sessionId: run.info.sessionId, response: '', error: 'Aborted' });
    this.notify(run.info.workspaceId, run.info.sessionId);
    return true;
  }

  /**
   * Stream a run's events over SSE, starting after `after`. A gap the buffer
   * no longer covers is filled with one `snapshot` event. Closing the response
   * only unsubscribes; it never stops the run.
   */
  subscribe(req: IncomingMessage, res: ServerResponse, runId: string, after = 0): boolean {
    const run = this.runs.get(runId);
    if (!run) return false;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    const oldest = run.events[0]?.seq ?? run.lastSeq + 1;
    if (after < oldest - 1) {
      const snap = this.snapshot(runId)!;
      res.write(frame({ seq: snap.seq, event: 'snapshot', data: { ...snap } }));
    } else {
      for (const evt of run.events) {
        if (evt.seq > after) res.write(frame(evt));
      }
    }
    if (run.info.status === 'done') {
      res.end();
      return true;
    }
    run.subscribers.add(res);
    const keepalive = setInterval(() => {
      writeSseFrame(res, ': ping\n\n');
    }, KEEPALIVE_MS);
    keepalive.unref();
    const cleanup = () => {
      clearInterval(keepalive);
      run.subscribers.delete(res);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    return true;
  }

  close(): void {
    this.closed = true;
    this.preserveDurableOnClose = true;
    for (const timer of this.leaseTimers.values()) clearTimeout(timer);
    this.leaseTimers.clear();
    for (const queue of this.queues.values()) {
      for (const run of queue.splice(0)) {
        this.finish(run, { ok: false, stopped: true, runId: run.info.runId, sessionId: run.info.sessionId, response: '', error: 'Daemon stopped' });
      }
    }
    for (const run of this.active.values()) run.controller.abort();
    for (const timer of this.retention.values()) clearTimeout(timer);
    this.retention.clear();
  }

  private start(run: AgentRun): void {
    const { workspaceId, sessionId, runId } = run.info;
    const key = sessionKey(workspaceId, sessionId);
    this.active.set(key, run);
    run.info.status = 'running';
    run.info.startedAt = Date.now();
    this.record(run, 'started', { runId, sessionId, startedAt: run.info.startedAt });
    this.notify(workspaceId, sessionId);
    const ctx: AgentRunContext = {
      info: run.info,
      signal: run.controller.signal,
      emit: (event, data) => this.record(run, event, data),
      requestClarification: (request) => this.waitForClarification(run, request),
    };
    void Promise.resolve()
      .then(() => run.execute(ctx))
      .catch((err: unknown) => ({
        ok: false,
        stopped: run.controller.signal.aborted,
        error: run.controller.signal.aborted ? 'Aborted' : err instanceof Error ? err.message : String(err),
      }))
      .then((complete) => {
        this.finish(run, { runId, sessionId, response: run.text, ...complete });
        if (this.active.get(key) === run) this.active.delete(key);
        if (!this.dispatch(workspaceId, sessionId)) this.notify(workspaceId, sessionId);
      });
  }

  private waitForClarification(run: AgentRun, request: AgentRunClarificationRequest): Promise<string> {
    if (run.controller.signal.aborted || run.info.status === 'done') {
      return Promise.resolve(request.defaultAnswer ?? '');
    }
    if (run.pendingClarification) {
      const prev = run.pendingClarification;
      run.pendingClarification = null;
      if (prev.timer) clearTimeout(prev.timer);
      prev.resolve(prev.request.defaultAnswer ?? '');
    }
    return new Promise<string>((resolve) => {
      const settle = (answer: string) => {
        if (run.pendingClarification?.request.id === request.id) {
          run.pendingClarification = null;
        }
        if (wait.timer) clearTimeout(wait.timer);
        run.controller.signal.removeEventListener('abort', onAbort);
        resolve(answer);
      };
      const onAbort = () => settle(request.defaultAnswer ?? '');
      const timeoutMs = typeof request.timeout === 'number' && request.timeout > 0 ? request.timeout : 300_000;
      const timer = setTimeout(() => {
        if (run.pendingClarification?.request.id === request.id) {
          this.record(run, 'clarify_resolved', { id: request.id, timedOut: true });
        }
        settle(request.defaultAnswer ?? '');
      }, timeoutMs);
      timer.unref();
      const wait: PendingClarificationWait = { request, resolve: settle, timer };
      run.pendingClarification = wait;
      run.controller.signal.addEventListener('abort', onAbort, { once: true });
      this.record(run, 'clarify_request', { ...request });
    });
  }

  private finish(run: AgentRun, complete: Record<string, unknown>): void {
    if (run.info.status === 'done') return;
    if (run.pendingClarification) {
      const prev = run.pendingClarification;
      run.pendingClarification = null;
      if (prev.timer) clearTimeout(prev.timer);
      prev.resolve(prev.request.defaultAnswer ?? '');
    }
    if (run.info.status === 'queued') run.onQueuedCancel?.(String(complete.error ?? 'Aborted'));
    run.info.status = 'done';
    run.complete = complete;
    this.record(run, 'complete', complete);
    if (!this.preserveDurableOnClose) this.options.onFinish?.(run.info);
    for (const res of run.subscribers) {
      try {
        res.end();
      } catch {
        // Ignore a broken pipe.
      }
    }
    run.subscribers.clear();
    const timer = setTimeout(() => {
      this.retention.delete(run.info.runId);
      this.runs.delete(run.info.runId);
    }, FINISHED_RUN_RETENTION_MS);
    timer.unref();
    this.retention.set(run.info.runId, timer);
  }

  private record(run: AgentRun, event: string, data: Record<string, unknown>): void {
    if (event === 'text_delta' && typeof data.delta === 'string' && data.delta) {
      run.text += data.delta;
      const last = run.contentBlocks.at(-1);
      if (last?.type === 'text') last.text += data.delta;
      else run.contentBlocks.push({ type: 'text', text: data.delta });
    }
    // Input can start before the complete call. Reserve its position just once.
    const callId = event === 'tool_input_start' ? data.id : data.toolCallId;
    if (typeof callId === 'string' && !run.tools.has(callId)
      && (event === 'tool_input_start' || event === 'tool_call' || event === 'tool_result')) {
      run.contentBlocks.push({ type: 'tool', toolId: run.tools.size + 1, toolCallId: callId });
      if (event === 'tool_input_start') {
        run.tools.set(callId, {
          toolCallId: callId,
          name: typeof data.toolName === 'string' ? data.toolName : 'unknown',
          status: 'running',
          inputStreaming: true,
        });
      }
    }
    if (event === 'tool_call' && typeof data.toolCallId === 'string') {
      run.tools.set(data.toolCallId, {
        toolCallId: data.toolCallId,
        name: typeof data.name === 'string' ? data.name : 'unknown',
        ...(data.args && typeof data.args === 'object' ? { args: data.args as Record<string, unknown> } : {}),
        status: 'running',
      });
    }
    if (event === 'tool_result' && typeof data.toolCallId === 'string') {
      const tool = run.tools.get(data.toolCallId);
      const status = data.status === 'failed' ? 'failed' : 'succeeded';
      run.tools.set(data.toolCallId, {
        toolCallId: data.toolCallId,
        name: tool?.name ?? (typeof data.name === 'string' ? data.name : 'unknown'),
        ...(tool?.args ? { args: tool.args } : {}),
        status,
        ...(typeof data.result === 'string' ? { result: data.result } : {}),
        ...(typeof data.error === 'string' ? { error: data.error } : {}),
      });
    }
    const evt: AgentRunEvent = { seq: ++run.lastSeq, event, data };
    run.events.push(evt);
    if (run.events.length > MAX_RUN_EVENTS) run.events.shift();
    const text = frame(evt);
    for (const res of run.subscribers) {
      if (!writeSseFrame(res, text)) run.subscribers.delete(res);
    }
  }

  private notify(workspaceId: string, sessionId: string): void {
    this.options.onSessionChange?.(
      workspaceId,
      sessionId,
      this.activeRun(workspaceId, sessionId),
      this.queued(workspaceId, sessionId),
    );
  }
}
