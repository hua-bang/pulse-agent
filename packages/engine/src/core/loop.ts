import { ToolSet, type StepResult, type ModelMessage } from "ai";
import type { Context, ClarificationRequest, Tool, LLMProviderFactory, SystemPromptOption, ModelType } from "../shared/types";
import type { EngineHookMap, OnCompactedEvent } from "../plugin/EnginePlugin.js";
import { streamTextAI } from "../ai";
import { createNestedToolExecutor, executeToolWithHooks, prepareToolPresentation } from './tool-execution.js';
import { withLLMRequestTiming, type LLMRequestTiming } from '../ai/timed-fetch.js';
import { maybeCompactContext, type CompactStats } from "../context";
import { estimateTokens } from "../context/estimate.js";
import {
  LLM_CALL_TIMEOUT_MS,
  LLM_FIRST_CHUNK_TIMEOUT_MS,
  MAX_COMPACTION_ATTEMPTS,
  MAX_ERROR_COUNT,
  MAX_STEPS,
  resolveProvider,
} from "../config/index.js";

/**
 * Coarse per-family input-token budgets. Used only to disambiguate
 * `finishReason='length'` between (a) prompt overflow and (b) output-cap
 * exhaustion. Doesn't need to be exact — a conservative lower bound keeps
 * us safe.
 *
 * Override per deployment via env: MODEL_CONTEXT_BUDGET (single global cap).
 */
const MODEL_CONTEXT_BUDGET_OVERRIDE = Number(process.env.MODEL_CONTEXT_BUDGET ?? 0) || undefined;
const LLM_TIMEOUT_CODE = 'LLM_TIMEOUT';
type LLMTimeoutReason = 'first-chunk' | 'total';
type ActiveToolExecution = {
  name: string;
  startedAt: number;
  inputPreview?: string;
  rawInput?: unknown;
};

function getToolCallId(part: unknown): string | undefined {
  if (!part || typeof part !== 'object') return undefined;
  const toolCallId = (part as { toolCallId?: unknown }).toolCallId;
  return typeof toolCallId === 'string' && toolCallId.length > 0 ? toolCallId : undefined;
}

function findIncompleteToolCallIds(messages: ModelMessage[]): Set<string> {
  const pendingToolCalls = new Set<string>();

  messages.forEach((message) => {
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) return;

    for (const part of content) {
      const type = part && typeof part === 'object' ? (part as { type?: unknown }).type : undefined;
      const toolCallId = getToolCallId(part);
      if (!toolCallId) continue;

      if (type === 'tool-call') {
        pendingToolCalls.add(toolCallId);
      } else if (type === 'tool-result') {
        pendingToolCalls.delete(toolCallId);
      }
    }
  });

  return pendingToolCalls;
}

function pruneIncompleteToolExchanges(messages: ModelMessage[]): ModelMessage[] {
  const incompleteToolCallIds = findIncompleteToolCallIds(messages);
  if (incompleteToolCallIds.size === 0) return messages;

  let removedParts = 0;
  const pruned = messages.flatMap((message) => {
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) return [message];

    const nextContent = content.filter((part) => {
      const type = part && typeof part === 'object' ? (part as { type?: unknown }).type : undefined;
      const toolCallId = getToolCallId(part);
      const shouldRemove = type === 'tool-call' && toolCallId !== undefined && incompleteToolCallIds.has(toolCallId);
      if (shouldRemove) removedParts += 1;
      return !shouldRemove;
    });

    if (nextContent.length === content.length) return [message];
    if (nextContent.length === 0) return [];
    return [{ ...message, content: nextContent } as ModelMessage];
  });

  console.warn(
    `[loop] Pruned ${removedParts} incomplete tool-call part(s) before LLM call`,
  );
  return pruned;
}

function resolveModelContextBudget(model?: string, modelType?: ModelType): number {
  if (MODEL_CONTEXT_BUDGET_OVERRIDE && MODEL_CONTEXT_BUDGET_OVERRIDE > 0) {
    return MODEL_CONTEXT_BUDGET_OVERRIDE;
  }
  const name = (model ?? '').toLowerCase();
  if (modelType === 'claude' || name.includes('claude')) {
    // Claude 3.5/4.x sonnet & opus all support 200K. Use 180K as safe budget.
    return 180_000;
  }
  if (name.includes('gpt-5') || name.includes('gpt-4.1') || name.includes('o1') || name.includes('o3')) {
    return 180_000;
  }
  if (name.includes('gpt-4o')) {
    return 110_000;
  }
  if (name.includes('gemini')) {
    return 900_000;
  }
  // Conservative default
  return 110_000;
}

function normalizeTimeoutMs(value: number): number | undefined {
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

function createLLMTimeoutError(
  reason: LLMTimeoutReason,
  timeoutMs: number,
  activeTool?: ActiveToolExecution,
): Error {
  const label = reason === 'first-chunk' ? 'first response chunk' : 'total request duration';
  const error = new Error(`LLM ${label} timed out after ${timeoutMs}ms`);
  error.name = 'LLMTimeoutError';
  (error as any).code = LLM_TIMEOUT_CODE;
  (error as any).timeoutReason = reason;
  (error as any).timeoutMs = timeoutMs;
  if (activeTool) {
    (error as any).activeTool = activeTool;
  }
  return error;
}

function isLLMTimeoutError(error: any): boolean {
  return error?.code === LLM_TIMEOUT_CODE || error?.name === 'LLMTimeoutError';
}

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms)) {
    return 'unknown duration';
  }
  if (ms < 1000) {
    return `${ms}ms`;
  }
  const seconds = ms / 1000;
  if (seconds < 60) {
    return `${seconds.toFixed(seconds >= 10 ? 0 : 1)}s`;
  }
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = Math.round(seconds % 60);
  return remainingSeconds > 0 ? `${minutes}m ${remainingSeconds}s` : `${minutes}m`;
}

function previewToolInput(input: unknown): string | undefined {
  const value = safeStringify(input).replace(/\s+/g, ' ').trim();
  if (!value) {
    return undefined;
  }
  return value.length > 180 ? `${value.slice(0, 180)}…` : value;
}

/**
 * Hook arrays passed into the loop by Engine.
 * Each array may contain handlers from multiple plugins + EngineOptions.
 */
export interface LoopHooks {
  beforeLLMCall?: Array<EngineHookMap['beforeLLMCall']>;
  prepareToolPresentation?: Array<EngineHookMap['prepareToolPresentation']>;
  afterLLMCall?: Array<EngineHookMap['afterLLMCall']>;
  beforeToolCall?: Array<EngineHookMap['beforeToolCall']>;
  afterToolCall?: Array<EngineHookMap['afterToolCall']>;
  onToolError?: Array<EngineHookMap['onToolError']>;
  onToolCall?: Array<EngineHookMap['onToolCall']>;
  onCompacted?: Array<EngineHookMap['onCompacted']>;
}

export interface CompactionEvent extends CompactStats {
  attempt: number;
  trigger: 'pre-loop' | 'length-retry';
  reason?: string;
  /** Summarizer call start and compaction end, for duration tracing. */
  startedAt?: number;
  finishedAt?: number;
}

export interface LoopOptions {
  onText?: (delta: string) => void;
  onReasoning?: (delta: string) => void;
  onToolCall?: (toolCall: any) => void;
  onToolResult?: (toolResult: any) => void;
  /**
   * Fired when the LLM starts emitting a tool's input JSON. Use this together
   * with `onToolInputDelta` to drive progressive UIs (e.g. streaming an
   * artifact preview in chat) before the tool actually executes.
   */
  onToolInputStart?: (chunk: { id: string; toolName: string }) => void;
  /**
   * Fired for each chunk of raw tool input JSON the LLM emits. `delta` is the
   * incremental text appended to the accumulating JSON string (NOT pre-parsed).
   */
  onToolInputDelta?: (chunk: { id: string; delta: string }) => void;
  /** Fired when the LLM finishes emitting a tool's input JSON. */
  onToolInputEnd?: (chunk: { id: string }) => void;
  /** Fired when context compaction actually starts (the summarization LLM call is in flight). */
  onCompactionStart?: (info: { beforeMessageCount: number; beforeEstimatedTokens: number }) => void;
  /** Per-run context window override (e.g. per-model); drives compaction trigger/target instead of env CONTEXT_WINDOW_TOKENS. */
  contextWindowTokens?: number;
  onStepFinish?: (step: StepResult<any>) => void;
  onClarificationRequest?: (request: ClarificationRequest) => Promise<string>;
  onCompacted?: (newMessages: ModelMessage[], event?: CompactionEvent) => void;
  onResponse?: (messages: StepResult<ToolSet>['response']['messages']) => void;
  abortSignal?: AbortSignal;
  /**
   * Controls terminal thrown LLM errors. `return` preserves the legacy
   * formatted-string result; `throw` lets a host render the original error.
   */
  errorMode?: 'return' | 'throw';
  runContext?: Record<string, any>;

  tools?: Record<string, Tool>;

  /** Custom LLM provider factory. Overrides the default provider when set. */
  provider?: LLMProviderFactory;
  /**
   * Named provider type. Used to construct a provider from env vars without importing the SDK.
   * Ignored when `provider` is set explicitly.
   * - `'openai'` → OPENAI_API_KEY / OPENAI_API_URL
   * - `'claude'` → ANTHROPIC_API_KEY / ANTHROPIC_API_URL
   */
  modelType?: ModelType;
  /** Model name passed to the provider. Overrides DEFAULT_MODEL when set. */
  model?: string;
  /**
   * Stable per-session cache-routing key, forwarded to the OpenAI-compatible
   * request path as `prompt_cache_key` (dropped on the Claude path). Hosts
   * derive it from provider+model+session so a session's requests keep
   * hitting the same upstream cache node.
   */
  promptCacheKey?: string;
  /** Custom system prompt. See SystemPromptOption for the three supported forms. */
  systemPrompt?: SystemPromptOption;

  /** Engine hook arrays - managed by Engine, not by callers directly. */
  hooks?: LoopHooks;

  /** Override the global MAX_STEPS for this loop invocation. */
  maxSteps?: number;
}

/**
 * Wraps read/ls tools to warn the model when it repeats the same access.
 * Keys include the requested range, so paging through a large file is not a
 * repeat, and a write or edit forgets the path, so re-reading changed content
 * is not flagged either. The seenPaths map lives for one loop() call.
 */
const READ_TOOL_NAMES = new Set(['read', 'ls']);
const WRITE_TOOL_NAMES = new Set(['write', 'edit']);

function wrapToolsWithReadDedup(
  tools: Record<string, Tool>,
  seenPaths: Map<string, number>,
): Record<string, Tool> {
  const accessKey = (name: string, input: any): { path: string; key: string } => {
    const path = String(input?.filePath ?? input?.path ?? name);
    return { path, key: `${path}#${input?.offset ?? ''}:${input?.limit ?? ''}` };
  };
  const forgetPath = (path: string) => {
    for (const key of seenPaths.keys()) {
      if (key.startsWith(`${path}#`)) seenPaths.delete(key);
    }
  };

  const wrapped: Record<string, Tool> = {};
  for (const name in tools) {
    if (!Object.hasOwn(tools, name)) continue;
    const t = tools[name];
    if (WRITE_TOOL_NAMES.has(name)) {
      wrapped[name] = {
        ...t,
        execute: async (input: any, ctx: any) => {
          const output = await t.execute(input, ctx);
          if (typeof input?.filePath === 'string') forgetPath(input.filePath);
          return output;
        },
      };
      continue;
    }
    if (!READ_TOOL_NAMES.has(name)) {
      wrapped[name] = t;
      continue;
    }
    wrapped[name] = {
      ...t,
      execute: async (input: any, ctx: any) => {
        const { path, key } = accessKey(name, input);
        const count = seenPaths.get(key) ?? 0;
        seenPaths.set(key, count + 1);
        const output = await t.execute(input, ctx);
        if (count > 0) {
          const note = `[You have already accessed "${path}" with the same range ${count} time(s) in this session and it has not been modified since. Avoid redundant reads unless strictly necessary.]`;
          if (typeof output === 'string') return `${output}\n${note}`;
          if (output && typeof output === 'object') return { ...output, _note: note };
        }
        return output;
      },
    };
  }
  return wrapped;
}

/** Wraps tools so each execute() passes through beforeToolCall / afterToolCall hooks. */
function wrapToolsWithHooks(
  tools: Record<string, Tool>,
  beforeHooks: Array<EngineHookMap['beforeToolCall']>,
  afterHooks: Array<EngineHookMap['afterToolCall']>,
  context: Context,
  onToolExecutionStart?: (tool: ActiveToolExecution) => symbol,
  onToolExecutionEnd?: (token: symbol) => void,
  policyTools: Record<string, Tool> = tools,
  errorHooks: Array<EngineHookMap['onToolError']> = [],
): Record<string, Tool> {
  const wrapped: Record<string, Tool> = {};
  for (const name in tools) {
    if (!Object.hasOwn(tools, name)) continue;
    const t = tools[name];
    if (typeof t.execute !== 'function') {
      wrapped[name] = t;
      continue;
    }

    wrapped[name] = {
      ...t,
      execute: async (input: any, ctx: any) => {
        const executionToken = onToolExecutionStart?.({
          name,
          startedAt: Date.now(),
          rawInput: input,
        });
        try {
          return await executeToolWithHooks(t, name, input, {
            context,
            beforeHooks,
            afterHooks,
            errorHooks,
            validate: false, // Direct tool input is validated by the AI SDK.
            toolContext: ctx,
            createNestedTools: toolContext => createNestedToolExecutor({
              getTools: () => policyTools,
              context,
              beforeHooks,
              afterHooks,
              errorHooks,
              toolContext,
            }),
          });
        } finally {
          if (executionToken) onToolExecutionEnd?.(executionToken);
        }
      },
    };
  }
  return wrapped;
}


function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

async function emitCompactionEvent(
  context: Context,
  options: LoopOptions | undefined,
  loopHooks: LoopHooks,
  params: {
    currentMessages: ModelMessage[];
    newMessages: ModelMessage[];
    trigger: CompactionEvent['trigger'];
    attempt: number;
    reason?: string;
    stats?: CompactStats;
    startedAt?: number;
    finishedAt?: number;
  },
): Promise<void> {
  const event: CompactionEvent = {
    attempt: params.attempt,
    trigger: params.trigger,
    reason: params.reason,
    forced: params.stats?.forced ?? params.trigger === 'length-retry',
    beforeMessageCount: params.stats?.beforeMessageCount ?? params.currentMessages.length,
    afterMessageCount: params.stats?.afterMessageCount ?? params.newMessages.length,
    beforeEstimatedTokens: params.stats?.beforeEstimatedTokens ?? estimateTokens(params.currentMessages),
    afterEstimatedTokens: params.stats?.afterEstimatedTokens ?? estimateTokens(params.newMessages),
    strategy: params.stats?.strategy ?? 'fallback',
    startedAt: params.startedAt,
    finishedAt: params.finishedAt,
  };

  if (options?.onCompacted) {
    options.onCompacted(params.newMessages, event);
  }

  const compactionHooks = loopHooks.onCompacted ?? [];
  if (compactionHooks.length === 0) {
    return;
  }

  const compactionEvent: OnCompactedEvent = event;
  const hookInput: Parameters<EngineHookMap['onCompacted']>[0] = {
    context,
    event: compactionEvent,
    previousMessages: [...params.currentMessages],
    newMessages: [...params.newMessages],
  };

  for (const hook of compactionHooks) {
    try {
      await hook(hookInput);
    } catch {
      // Keep compaction as best-effort; plugin failures must not block the main loop.
    }
  }
}

export async function loop(context: Context, options?: LoopOptions): Promise<string> {
  let errorCount = 0;
  let totalSteps = 0;
  // Compactions since the last completed LLM call. The cap stops a loop of
  // compactions that never let a request through; it is not a per-run quota,
  // so a long agent run can compact again once it has made progress.
  let consecutiveCompactions = 0;
  let totalCompactions = 0;
  // After a compaction, history must grow past this before the pre-loop check
  // runs again. Without it, a result that stays above the trigger (one huge
  // recent exchange) would cost a summarizer call on every step.
  let nextPreLoopFloor = 0;
  let consecutiveOutputCapHits = 0;
  let lastObservedInputTokens: number | undefined;
  let lastObservedMessageCount = 0;
  const seenPaths = new Map<string, number>();

  const loopHooks = options?.hooks ?? {};
  // Resolve once so streaming and compaction always talk to the same provider.
  const provider = resolveProvider(options?.provider, options?.modelType);

  const getObservedTokens = (): number | undefined => {
    if (lastObservedInputTokens === undefined) return undefined;
    if (context.messages.length < lastObservedMessageCount) return undefined;
    if (context.messages.length === lastObservedMessageCount) return lastObservedInputTokens;
    return lastObservedInputTokens + estimateTokens(context.messages.slice(lastObservedMessageCount));
  };

  const compact = async (trigger: CompactionEvent['trigger'], force: boolean): Promise<'aborted' | boolean> => {
    if (consecutiveCompactions >= MAX_COMPACTION_ATTEMPTS) return false;
    const observedTokens = getObservedTokens();
    if (
      !force
      && nextPreLoopFloor > 0
      && Math.max(estimateTokens(context.messages), observedTokens ?? 0) < nextPreLoopFloor
    ) {
      return false;
    }
    let startedAt: number | undefined;
    const { didCompact, reason, newMessages, stats } = await maybeCompactContext(context, {
      force,
      provider,
      model: options?.model,
      modelType: options?.modelType,
      contextWindowTokens: options?.contextWindowTokens,
      observedTokens,
      onStart: (info) => {
        startedAt = Date.now();
        options?.onCompactionStart?.(info);
      },
      abortSignal: options?.abortSignal,
    });
    const finishedAt = Date.now();
    if (options?.abortSignal?.aborted) return 'aborted';
    if (!didCompact || !newMessages) return false;

    consecutiveCompactions++;
    totalCompactions++;
    lastObservedInputTokens = undefined;
    lastObservedMessageCount = 0;
    nextPreLoopFloor = Math.ceil((stats?.afterEstimatedTokens ?? estimateTokens(newMessages)) * 1.25);
    const history = context.messages;
    // Snapshot first: a host may rewrite `history` in place inside onCompacted,
    // and plugin hooks must still see the pre-compaction messages.
    const previousMessages = [...history];
    await emitCompactionEvent(context, options, loopHooks, {
      currentMessages: previousMessages,
      newMessages,
      trigger,
      attempt: totalCompactions,
      reason,
      stats,
      startedAt,
      finishedAt,
    });
    // Hosts usually apply the result in onCompacted. When none did, apply it
    // in place so the next request really uses the compacted history.
    if (context.messages === history && history !== newMessages) {
      history.splice(0, history.length, ...newMessages);
    }
    return true;
  };

  while (true) {
    let requestStartAt: number | undefined;
    let firstChunkAt: number | undefined;
    let firstTextAt: number | undefined;
    let lastChunkAt: number | undefined;
    // Filled by the provider's timed fetch; splits the first-chunk wait into
    // "request -> response headers" and "headers -> first chunk".
    const requestTiming: LLMRequestTiming = { attempts: 0 };
    let llmCallStarted = false;

    try {
      if (options?.abortSignal?.aborted) {
        return 'Request aborted.';
      }

      const preLoop = await compact('pre-loop', false);
      if (preLoop === 'aborted') {
        return 'Request aborted.';
      }
      if (preLoop) {
        continue;
      }

      if (options?.abortSignal?.aborted) {
        return 'Request aborted.';
      }

      let tools = options?.tools || {};
      let systemPrompt = options?.systemPrompt;

      // --- beforeLLMCall hooks ---
      if (loopHooks.beforeLLMCall?.length) {
        for (const hook of loopHooks.beforeLLMCall) {
          const result = await hook({ context, systemPrompt, tools, runContext: options?.runContext, model: options?.model });
          if (result) {
            if ('systemPrompt' in result && result.systemPrompt !== undefined) {
              systemPrompt = result.systemPrompt;
            }
            if ('tools' in result && result.tools !== undefined) {
              tools = result.tools;
            }
          }
        }
      }

      // Inject read/ls deduplication warnings
      // Nested callers (scripts, sub-agents) get the policy table without the
      // model-facing duplicate-read notes.
      const policyTools = tools;
      tools = wrapToolsWithReadDedup(tools, seenPaths);
      const presentation = await prepareToolPresentation({
        context, tools, systemPrompt, runContext: options?.runContext, model: options?.model,
      }, loopHooks.prepareToolPresentation);
      tools = presentation.tools;
      systemPrompt = presentation.systemPrompt;

      const activeToolExecutions = new Map<symbol, ActiveToolExecution>();
      const getActiveToolExecution = (): ActiveToolExecution | undefined => {
        let oldest: ActiveToolExecution | undefined;
        for (const tool of activeToolExecutions.values()) {
          if (!oldest || tool.startedAt < oldest.startedAt) {
            oldest = tool;
          }
        }
        if (!oldest) return undefined;
        return {
          name: oldest.name,
          startedAt: oldest.startedAt,
          inputPreview: oldest.inputPreview ?? previewToolInput(oldest.rawInput),
        };
      };
      const onToolExecutionStart = (tool: ActiveToolExecution): symbol => {
        const token = Symbol(tool.name);
        activeToolExecutions.set(token, tool);
        return token;
      };
      const onToolExecutionEnd = (token: symbol) => {
        activeToolExecutions.delete(token);
      };

      // Wrap tools with execution tracking and beforeToolCall / afterToolCall hooks
      const beforeToolHooks = loopHooks.beforeToolCall ?? [];
      const afterToolHooks = loopHooks.afterToolCall ?? [];
      tools = wrapToolsWithHooks(
        tools,
        beforeToolHooks,
        afterToolHooks,
        context,
        onToolExecutionStart,
        onToolExecutionEnd,
        policyTools,
        loopHooks.onToolError ?? [],
      );

      // Prepare tool execution context
      const toolExecutionContext = {
        onClarificationRequest: options?.onClarificationRequest,
        abortSignal: options?.abortSignal,
        runContext: options?.runContext,
        llm: {
          provider,
          model: options?.model,
          modelType: options?.modelType,
          contextWindowTokens: options?.contextWindowTokens,
        },
      };

      if (options?.abortSignal?.aborted) {
        return 'Request aborted.';
      }

      requestStartAt = Date.now();
      llmCallStarted = true;
      const llmAbortController = new AbortController();
      let timeoutError: Error | undefined;
      let firstChunkTimeoutId: ReturnType<typeof setTimeout> | undefined;
      let callTimeoutId: ReturnType<typeof setTimeout> | undefined;
      let rejectLLMWait: ((error: Error) => void) | undefined;
      const firstChunkTimeoutMs = normalizeTimeoutMs(LLM_FIRST_CHUNK_TIMEOUT_MS);
      const callTimeoutMs = normalizeTimeoutMs(LLM_CALL_TIMEOUT_MS);
      const llmWaitAbortPromise = new Promise<never>((_resolve, reject) => {
        rejectLLMWait = reject;
      });

      const rejectLLMWaitOnce = (error: Error) => {
        if (!rejectLLMWait) {
          return;
        }
        rejectLLMWait(error);
        rejectLLMWait = undefined;
      };

      const abortLLM = (reason?: Error) => {
        if (!llmAbortController.signal.aborted) {
          llmAbortController.abort(reason);
        }
      };

      const handleTimeout = (reason: LLMTimeoutReason, timeoutMs: number) => {
        const error = timeoutError ?? createLLMTimeoutError(reason, timeoutMs, getActiveToolExecution());
        timeoutError = error;
        abortLLM(error);
        rejectLLMWaitOnce(error);
      };

      const handleCallerAbort = () => {
        const abortError = new Error('Aborted');
        abortError.name = 'AbortError';
        abortLLM(abortError);
        rejectLLMWaitOnce(abortError);
      };

      const clearFirstChunkTimeout = () => {
        if (firstChunkTimeoutId) {
          clearTimeout(firstChunkTimeoutId);
          firstChunkTimeoutId = undefined;
        }
      };

      const disposeLLMTimeouts = () => {
        clearFirstChunkTimeout();
        if (callTimeoutId) {
          clearTimeout(callTimeoutId);
          callTimeoutId = undefined;
        }
        rejectLLMWait = undefined;
        options?.abortSignal?.removeEventListener('abort', handleCallerAbort);
      };

      if (options?.abortSignal?.aborted) {
        handleCallerAbort();
      } else {
        options?.abortSignal?.addEventListener('abort', handleCallerAbort, { once: true });
      }

      if (firstChunkTimeoutMs) {
        firstChunkTimeoutId = setTimeout(() => {
          if (firstChunkAt === undefined) {
            handleTimeout('first-chunk', firstChunkTimeoutMs);
          }
        }, firstChunkTimeoutMs);
      }

      if (callTimeoutMs) {
        callTimeoutId = setTimeout(() => {
          handleTimeout('total', callTimeoutMs);
        }, callTimeoutMs);
      }

      let text: string;
      let steps: StepResult<any>[];
      let finishReason: string;
      let usage: any;
      let terminalStreamError: unknown;

      try {
        const prunedMessages = pruneIncompleteToolExchanges(context.messages);
        if (prunedMessages !== context.messages) {
          // Mutate in place: hosts may hold the array reference and append
          // step messages to it from onResponse. Reassigning would detach the
          // loop from those appends, so the model would never see its own tool
          // results and would repeat the same calls until maxSteps.
          context.messages.splice(0, context.messages.length, ...prunedMessages);
        }
        const messagesForLLM = context.messages;

        const onText = options?.onText;
        const onReasoning = options?.onReasoning;
        const onToolCall = options?.onToolCall;
        const onToolResult = options?.onToolResult;
        const onToolInputStart = options?.onToolInputStart;
        const onToolInputDelta = options?.onToolInputDelta;
        const onToolInputEnd = options?.onToolInputEnd;
        const toolCallHooks = loopHooks.onToolCall ?? [];

        const result = withLLMRequestTiming(requestTiming, () => streamTextAI(messagesForLLM, tools, {
          abortSignal: llmAbortController.signal,
          toolExecutionContext: {
            ...toolExecutionContext,
            abortSignal: llmAbortController.signal,
          },
          provider,
          model: options?.model,
          modelType: options?.modelType,
          promptCacheKey: options?.promptCacheKey,
          systemPrompt,
          onError: ({ error }) => {
            terminalStreamError = error;
          },
          onStepFinish: (step) => {
            options?.onStepFinish?.(step);
          },
          onChunk: ({ chunk }) => {
            const chunkAt = Date.now();
            if (firstChunkAt === undefined) {
              firstChunkAt = chunkAt;
              clearFirstChunkTimeout();
            }
            lastChunkAt = chunkAt;
            switch (chunk.type) {
              case 'text-delta':
                if (firstTextAt === undefined) {
                  firstTextAt = chunkAt;
                }
                onText?.(chunk.text);
                break;
              case 'reasoning-delta': {
                const reasoningDelta = (chunk as { text?: unknown }).text;
                if (typeof reasoningDelta === 'string' && reasoningDelta) {
                  onReasoning?.(reasoningDelta);
                }
                break;
              }
              case 'tool-call':
                onToolCall?.(chunk);
                if (toolCallHooks.length > 0) {
                  for (const hook of toolCallHooks) {
                    Promise.resolve(hook({ context, toolCall: chunk })).catch(() => undefined);
                  }
                }
                break;
              case 'tool-result':
                onToolResult?.(chunk);
                break;
              // Tool-input streaming. AI SDK v6 emits these for every tool the
              // LLM invokes; we forward them verbatim so the renderer can drive
              // a progressive preview keyed by `chunk.id` (which matches the
              // `toolCallId` on the final `tool-call` chunk).
              case 'tool-input-start':
                onToolInputStart?.({ id: chunk.id, toolName: chunk.toolName });
                break;
              case 'tool-input-delta':
                onToolInputDelta?.({ id: chunk.id, delta: chunk.delta });
                break;
              case 'tool-input-end':
                onToolInputEnd?.({ id: chunk.id });
                break;
            }
          },
        }));

        // SDK result promises can remain pending when toModelOutput throws
        // during finish-step. Observe the actual stream as well, so a failed
        // converter rejects this turn instead of waiting for the total timeout.
        const streamFailurePromise = new Promise<never>((_resolve, reject) => {
          if (result.consumeStream) {
            Promise.resolve(result.consumeStream({ onError: reject })).catch(reject);
          }
        });

        const usagePromise = (result as any).usage;
        const llmCompletionPromise = Promise.all([
          result.text,
          result.steps,
          result.finishReason,
          usagePromise ? Promise.resolve(usagePromise) : Promise.resolve(undefined),
        ]) as Promise<[string, StepResult<any>[], string, any]>;

        [text, steps, finishReason, usage] = await Promise.race([
          llmCompletionPromise,
          llmWaitAbortPromise,
          streamFailurePromise,
        ]);
      } catch (error) {
        if (timeoutError) throw timeoutError;
        if (terminalStreamError !== undefined && isNoOutputGeneratedError(error)) {
          throw terminalStreamError;
        }
        throw error;
      } finally {
        disposeLLMTimeouts();
      }

      // Every LLM call spends at least one step, even when the provider
      // reports none, so retry paths always move toward maxSteps.
      totalSteps += Math.max(steps.length, 1);
      consecutiveCompactions = 0;
      if (finishReason !== 'length') {
        consecutiveOutputCapHits = 0;
      }

      const observedInput = (usage as any)?.inputTokens ?? (usage as any)?.input_tokens;
      if (typeof observedInput === 'number' && Number.isFinite(observedInput) && observedInput > 0) {
        lastObservedInputTokens = observedInput;
        lastObservedMessageCount = context.messages.length;
      }

      for (const step of steps) {
        if (step.response?.messages?.length) {
          const messages = [...step.response.messages];
          options?.onResponse?.(messages);
        }
      }

      // --- afterLLMCall hooks ---
      if (loopHooks.afterLLMCall?.length) {
        for (const hook of loopHooks.afterLLMCall) {
          await hook({
            context,
            finishReason,
            text,
            usage,
            model: options?.model,
            requestId: requestTiming.requestId,
            timings: {
              requestStartAt,
              responseHeadersAt: requestTiming.responseHeadersAt,
              firstChunkAt,
              firstTextAt,
              lastChunkAt,
              httpAttempts: requestTiming.attempts || undefined,
            },
          });
        }
      }

      if (options?.abortSignal?.aborted) {
        return 'Request aborted.';
      }

      if (finishReason === 'stop') {
        if (!text) {
          // An empty stop retries, but a model that keeps answering empty
          // must not loop past the step budget.
          if (totalSteps >= (options?.maxSteps ?? MAX_STEPS)) {
            return EMPTY_RESPONSE_MESSAGE;
          }
          continue;
        }
        return text || 'Task completed.';
      }

      if (finishReason === 'length') {
        // `finishReason === 'length'` is ambiguous:
        //   (a) prompt exceeded the model's context window, or
        //   (b) per-call output cap (`maxOutputTokens`) was exhausted —
        //       common with Claude when reasoning tokens eat the whole 4096
        //       default cap before any text is emitted.
        //
        // Previously we always treated it as (a) and force-compacted, which
        // never helps case (b) and silently shrinks healthy sessions. Now we
        // disambiguate using `usage.inputTokens` against a per-model context
        // budget. Output-cap hits just continue the loop so the model can
        // resume; only true overflow triggers compaction.
        const inputTokens = (usage as any)?.inputTokens ?? (usage as any)?.input_tokens;
        const modelContextBudget = options?.contextWindowTokens && options.contextWindowTokens > 0
          ? options.contextWindowTokens
          : resolveModelContextBudget(options?.model, options?.modelType);
        const looksLikeContextOverflow =
          typeof inputTokens === 'number' && inputTokens >= modelContextBudget * 0.8;

        if (!looksLikeContextOverflow) {
          // Output-cap hit (case b). Don't compact. Loop continues; if the
          // SDK already wrote a partial assistant message into the step
          // history, the next iteration will see it and resume naturally.
          // Bounded: a model that spends the whole cap on reasoning every
          // time would otherwise loop without limit.
          consecutiveOutputCapHits++;
          if (
            consecutiveOutputCapHits >= MAX_OUTPUT_CAP_CONTINUES
            || totalSteps >= (options?.maxSteps ?? MAX_STEPS)
          ) {
            return text || 'Output limit reached; the response may be incomplete.';
          }
          continue;
        }

        // True context overflow (case a).
        const compacted = await compact('length-retry', true);
        if (compacted === 'aborted') {
          return 'Request aborted.';
        }
        if (compacted) {
          continue;
        }
        return text || 'Context limit reached.';
      }

      if (finishReason === 'content-filter') {
        // Provider's safety/policy layer rejected the response. Surface a more
        // actionable message so users know it's not an internal bug. Log the
        // event with usage details so operators can correlate by timestamp.
        console.warn('[loop] content-filter finishReason', {
          textLen: text?.length ?? 0,
          textTail: typeof text === 'string' ? text.slice(-200) : undefined,
          inputTokens: (usage as any)?.inputTokens,
          outputTokens: (usage as any)?.outputTokens,
          model: options?.model,
          modelType: options?.modelType,
          msgCount: context.messages.length,
        });
        return text || '⚠️ Upstream content filter blocked this response (provider safety policy). Try rephrasing, splitting the request, or switching model.';
      }

      if (finishReason === 'error') {
        console.warn('[loop] error finishReason', {
          textLen: text?.length ?? 0,
          inputTokens: (usage as any)?.inputTokens,
          outputTokens: (usage as any)?.outputTokens,
          model: options?.model,
          modelType: options?.modelType,
        });
        if (options?.errorMode === 'throw') {
          const finishError = Object.assign(
            new Error(text || 'Task failed.'),
            { name: 'LLMFinishReasonError', finishReason: 'error' as const },
          );
          throw finishError;
        }
        return text || 'Task failed.';
      }

      if (finishReason === 'tool-calls') {
        if (totalSteps >= (options?.maxSteps ?? MAX_STEPS)) {
          return text || 'Max steps reached, task may be incomplete.';
        }
        continue;
      }

      if (!text) {
        if (totalSteps >= (options?.maxSteps ?? MAX_STEPS)) {
          return EMPTY_RESPONSE_MESSAGE;
        }
        continue;
      }

      return text || 'Task completed.';
    } catch (error: any) {
      if (options?.abortSignal?.aborted || error?.name === 'AbortError') {
        return 'Request aborted.';
      }

      // The normal afterLLMCall hook already observed this terminal finish
      // reason above. Let host-facing throw mode reject without reporting the
      // same turn as a second caught exception.
      if (error?.name === 'LLMFinishReasonError' && options?.errorMode === 'throw') {
        throw error;
      }

      if (isNoOutputGeneratedError(error)) {
        console.warn('[loop] LLM stream produced no output', {
          model: options?.model,
          modelType: options?.modelType,
          name: error?.name,
          status: error?.status ?? error?.statusCode,
          cause: error?.cause,
          responseBody: error?.responseBody,
          data: error?.data,
          stack: error?.stack,
        });
      }

      // Tell observers about the backoff wait before it starts, so traces
      // show it as a span instead of an unexplained gap.
      const retry = !isContextOverflowError(error) && errorCount + 1 < MAX_ERROR_COUNT && isRetryableError(error)
        ? { attempt: errorCount + 1, delayMs: retryDelayMs(errorCount + 1) }
        : undefined;
      if (llmCallStarted && loopHooks.afterLLMCall?.length) {
        try {
          for (const hook of loopHooks.afterLLMCall) {
            await hook({
              context,
              finishReason: 'error',
              text: '',
              usage: undefined,
              error,
              model: options?.model,
              requestId: requestTiming.requestId,
              retry,
              timings: {
                requestStartAt,
                responseHeadersAt: requestTiming.responseHeadersAt,
                firstChunkAt,
                firstTextAt,
                lastChunkAt,
                httpAttempts: requestTiming.attempts || undefined,
              },
            });
          }
        } catch (hookError) {
          console.warn('[loop] afterLLMCall hook failed while recording LLM error', hookError);
        }
      }

      // Most providers report prompt overflow as a 400 error, not as
      // finishReason 'length'. Compact and retry instead of failing the turn.
      if (isContextOverflowError(error)) {
        const compacted = await compact('length-retry', true);
        if (compacted === 'aborted') {
          return 'Request aborted.';
        }
        if (compacted) {
          continue;
        }
      }

      errorCount++;
      if (errorCount >= MAX_ERROR_COUNT) {
        if (options?.errorMode === 'throw') {
          throw error;
        }
        const formatted = formatUpstreamError(error);
        return formatted ?? `Failed after ${errorCount} errors: ${error?.message ?? String(error)}`;
      }

      if (isRetryableError(error)) {
        const delay = retryDelayMs(errorCount);
        try {
          await sleep(delay, options?.abortSignal);
        } catch (sleepError: any) {
          if (options?.abortSignal?.aborted || sleepError?.name === 'AbortError') {
            return 'Request aborted.';
          }
          throw sleepError;
        }
        continue;
      }

      if (options?.errorMode === 'throw') {
        throw error;
      }
      return formatUpstreamError(error) ?? `Error: ${error?.message ?? String(error)}`;
    }
  }
}

function formatUpstreamError(error: any): string | null {
  if (isLLMTimeoutError(error)) {
    const timeoutMs = Number(error?.timeoutMs);
    const activeTool = error?.activeTool as ActiveToolExecution | undefined;
    if (activeTool) {
      const elapsedMs = Date.now() - activeTool.startedAt;
      const details = [
        `工具：\`${activeTool.name}\``,
        `已执行：${formatDurationMs(elapsedMs)}`,
      ];
      if (activeTool.inputPreview) {
        details.push(`输入预览：\`${activeTool.inputPreview}\``);
      }
      return [
        '⚠️ 工具执行超时。',
        '',
        `本次工具调用在 ${formatDurationMs(timeoutMs)} 内没有完成，已主动中止以释放 remote-server 的运行锁。`,
        details.join('\n'),
        '',
        '这通常不是上游模型首包慢，而是 shell/git/网络/API 等工具执行挂住或等待交互。建议检查命令是否需要非交互参数、是否卡在编辑器/凭据/网络等待；如确实需要等待更久，可调整 `LLM_CALL_TIMEOUT_MS`。',
      ].join('\n');
    }

    const timeoutReason = error?.timeoutReason === 'total' ? '完整响应' : '首个响应块';
    return [
      '⚠️ 上游模型请求超时。',
      '',
      `本次 LLM 调用在 ${formatDurationMs(timeoutMs)} 内没有收到${timeoutReason}，已主动中止以释放 remote-server 的运行锁。建议先用 \`/compact\` 压缩上下文，或用 \`/new\` 开新会话后继续；如确实需要等待更久，可调整 \`LLM_FIRST_CHUNK_TIMEOUT_MS\` / \`LLM_CALL_TIMEOUT_MS\`。`,
    ].join('\n');
  }

  const messages = collectErrorMessages(error);
  const combined = messages.join('\n').toLowerCase();
  if (
    combined.includes('failed to read request body') ||
    combined.includes('timed out reading request body') ||
    combined.includes('user_request_timeout')
  ) {
    return [
      '⚠️ 上游模型服务读取请求体失败或超时。',
      '',
      '这通常表示本次上下文或工具输出较大，代理/上游在上传请求体阶段失败。建议先用 `/compact` 压缩上下文，或用 `/new` 开新会话后继续；如果需要排查现场，可用返回的 runId 到 devtools 或 pm2 日志查看对应 LLM span。',
    ].join('\n');
  }

  if (combined.includes('no output generated')) {
    if (isLocalCrash(error)) {
      const errorName = error?.name ?? 'Error';
      const errorMessage = error?.message ?? '(empty)';
      return [
        '⚠️ 本地代码在准备 LLM 请求时崩溃（非上游错误）。',
        '',
        'AI SDK 抛出 "No output generated" 是因为流在产出 token 前就被本地异常打断；原始异常已被 AI SDK 吞掉，但通常会在 pm2 error log 中单独打印（搜 "TypeError" / "SyntaxError" 或本条警告前后的栈）。常见原因：',
        '- 工具的 zod schema 不兼容当前 zod 版本（例如 zod v4 下误用 `z.record(z.string())` 单参数语法，应改为 `z.record(z.string(), z.string())`）',
        '- 自定义 provider / transformer 在序列化工具参数或消息时抛错',
        '- context 中含有无法序列化的对象',
        '',
        `错误类型：${errorName}`,
        `错误消息：${errorMessage}`,
      ].join('\n');
    }

    const detail = pickFirstNonEmpty(messages, 'no output generated');
    if (!hasUpstreamFailureMetadata(error)) {
      return [
        '⚠️ 模型请求没有产出任何输出。',
        '',
        '请求在产出 token 前结束，但 AI SDK 没有保留足够的根因信息，暂时无法判断是上游服务、Provider 配置还是本地请求准备阶段导致。',
        '',
        detail ? `底层错误：${detail}` : '建议先重试；如果持续发生，再检查模型配置与运行日志。',
      ].join('\n');
    }

    return [
      '⚠️ 上游模型没有产出任何输出。',
      '',
      '这一般是上游 stream 在产出 token 前就出错了 — 常见原因：',
      '- Provider 类型与 base URL 不匹配（例如把 Claude provider 指到一个只讲 OpenAI 协议的代理，反之亦然）',
      '- API Key 不正确 / 未对该模型授权',
      '- model id 在上游不存在或被下线',
      '- 代理把上游错误吞了，只返回了一个空 stream',
      '',
      detail ? `底层错误：${detail}` : '建议先在 Models & Providers 面板用 Fetch 验证 base URL + API Key，再检查 model id 是否正确。',
    ].join('\n');
  }

  return null;
}

function pickFirstNonEmpty(messages: string[], excludeIncluding: string): string | undefined {
  const lowered = excludeIncluding.toLowerCase();
  for (const message of messages) {
    const trimmed = message.trim();
    if (!trimmed) continue;
    if (trimmed.toLowerCase().includes(lowered)) continue;
    return trimmed.length > 240 ? `${trimmed.slice(0, 240)}…` : trimmed;
  }
  return undefined;
}

function collectErrorMessages(value: unknown, seen = new Set<object>()): string[] {
  if (value === undefined || value === null) {
    return [];
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) {
      return [];
    }
    const parsed = parseJsonObject(trimmed);
    if (parsed) {
      return [trimmed, ...collectErrorMessages(parsed, seen)];
    }
    // Parse SSE data lines so error details inside streamed responses are surfaced.
    if (trimmed.includes('\ndata:') || trimmed.startsWith('data:')) {
      const sseMessages: string[] = [];
      for (const line of trimmed.split('\n')) {
        const payload = line.startsWith('data:') ? line.slice(5).trim() : null;
        if (payload && payload !== '[DONE]') {
          const dataParsed = parseJsonObject(payload);
          if (dataParsed) {
            sseMessages.push(...collectErrorMessages(dataParsed, seen));
          }
        }
      }
      if (sseMessages.length > 0) {
        return [trimmed, ...sseMessages];
      }
    }
    return [trimmed];
  }

  if (typeof value !== 'object') {
    return [String(value)];
  }

  if (seen.has(value)) {
    return [];
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.flatMap((item) => collectErrorMessages(item, seen));
  }

  const record = value as Record<string, unknown>;
  const fields = ['message', 'responseBody', 'body', 'data', 'error', 'cause', 'lastError', 'errors'];
  return fields.flatMap((field) => collectErrorMessages(record[field], seen));
}

function parseJsonObject(text: string): unknown | null {
  if (!text.startsWith('{') && !text.startsWith('[')) {
    return null;
  }

  try {
    return JSON.parse(text);
  } catch {
    // The string may be mixed content (e.g. a JSON prefix followed by SSE events).
    // Try to extract just the leading JSON value via a balanced-delimiter scan.
    const end = findJsonEnd(text);
    if (end > 0 && end < text.length) {
      try {
        return JSON.parse(text.slice(0, end));
      } catch {
        // fall through
      }
    }
    return null;
  }
}

function findJsonEnd(text: string): number {
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (inString) {
      if (c === '\\') escape = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      continue;
    }
    if (c === '{' || c === '[') {
      depth++;
    } else if (c === '}' || c === ']') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

const MAX_OUTPUT_CAP_CONTINUES = 3;
const EMPTY_RESPONSE_MESSAGE = 'Max steps reached; the model returned an empty response.';

const CONTEXT_OVERFLOW_PATTERN = /prompt is too long|context[_ ]length[_ ]exceeded|maximum context length|exceeds? the context window|context window (?:is )?exceeded|input is too long|too many (?:input )?tokens|request too large|reduce the length of the messages/i;

const RATE_LIMIT_PATTERN = /rate limit|per[- ]minute|per min|\bTPM\b/i;

/**
 * Prompt-overflow rejection from the provider. Gateways use 400 or 413; a
 * retry wrapper may hide the status on `lastError`/`cause`. Throughput limits
 * (429, "tokens per minute") reuse similar words and are excluded.
 */
export function isContextOverflowError(error: unknown): boolean {
  const candidates = [error, (error as any)?.lastError, (error as any)?.cause];
  for (const candidate of candidates) {
    const status = (candidate as any)?.status ?? (candidate as any)?.statusCode;
    if (typeof status === 'number' && status !== 400 && status !== 413) {
      return false;
    }
  }
  const messages = collectErrorMessages(error);
  if (messages.some((message) => RATE_LIMIT_PATTERN.test(message))) {
    return false;
  }
  return messages.some((message) => CONTEXT_OVERFLOW_PATTERN.test(message));
}

function retryDelayMs(errorCount: number): number {
  return Math.min(2000 * Math.pow(2, errorCount - 1), 30000);
}

function isRetryableError(error: any): boolean {
  const status = error?.status ?? error?.statusCode;
  if (status === 429 || status === 500 || status === 502 || status === 503) {
    return true;
  }
  // "No output generated" means the upstream opened a stream but produced no
  // tokens before failing — this is a transient condition worth retrying.
  // Local crashes (TypeError, schema conversion failures, etc.) also surface as
  // "No output generated" but are deterministic — retrying just burns 3 attempts
  // and spams the logs, so skip them.
  if (isNoOutputGeneratedError(error)) {
    return !isLocalCrash(error);
  }
  return false;
}

function isNoOutputGeneratedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { name?: unknown; message?: unknown };
  return candidate.name === 'AI_NoOutputGeneratedError'
    || (typeof candidate.message === 'string'
      && candidate.message.toLowerCase().includes('no output generated'));
}

function isLocalCrash(error: any): boolean {
  if (!error) return false;
  const name = error?.name;
  return name === 'TypeError' || name === 'SyntaxError' || name === 'ReferenceError' || name === 'RangeError';
}

function hasUpstreamFailureMetadata(error: any): boolean {
  if (!error) return false;
  const hasHttpStatus = typeof error?.status === 'number' || typeof error?.statusCode === 'number';
  const hasResponseBody = typeof error?.responseBody === 'string' && error.responseBody.length > 0;
  const hasData = error?.data !== undefined;
  return hasHttpStatus || hasResponseBody || hasData;
}

function sleep(ms: number, abortSignal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (abortSignal?.aborted) {
      const abortError = new Error('Aborted');
      abortError.name = 'AbortError';
      reject(abortError);
      return;
    }

    let timeoutId: ReturnType<typeof setTimeout>;

    const onAbort = () => {
      clearTimeout(timeoutId);
      if (abortSignal) {
        abortSignal.removeEventListener('abort', onAbort);
      }
      const abortError = new Error('Aborted');
      abortError.name = 'AbortError';
      reject(abortError);
    };

    timeoutId = setTimeout(() => {
      if (abortSignal) {
        abortSignal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, ms);

    if (abortSignal) {
      abortSignal.addEventListener('abort', onAbort, { once: true });
    }
  });
}
