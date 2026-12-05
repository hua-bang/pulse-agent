import type { FlexibleSchema, ModelMessage, LanguageModel } from "ai";

/**
 * Custom LLM provider factory - receives a model name and returns a LanguageModel.
 * Use this to plug in any Vercel AI SDK-compatible provider.
 *
 * @example
 * import { createOpenAI } from '@ai-sdk/openai';
 * const provider: LLMProviderFactory = createOpenAI({ apiKey: '...' }).chat;
 *
 * @example
 * import { createAnthropic } from '@ai-sdk/anthropic';
 * const provider: LLMProviderFactory = createAnthropic({ apiKey: '...' });
 */
export type LLMProviderFactory = (model: string) => LanguageModel;

/**
 * Named LLM provider type. Used to select a built-in provider from environment variables
 * without needing to import or construct the SDK adapter manually.
 *
 * - `'openai'` — uses OPENAI_API_KEY / OPENAI_API_URL
 * - `'claude'` — uses ANTHROPIC_API_KEY / ANTHROPIC_API_URL
 */
export type ModelType = 'openai' | 'claude';

/**
 * System prompt customization.
 * - `string` — replaces the built-in prompt entirely.
 * - `() => string` — factory evaluated on every request (supports dynamic prompts).
 * - `{ append: string }` — appends extra content after the built-in prompt.
 */
export type SystemPromptOption =
  | string
  | (() => string)
  | { append: string };

/**
 * Hooks that fire around every tool execution.
 *
 * @example
 * const hooks: ToolHooks = {
 *   onBeforeToolCall: (name, input) => {
 *     if (name === 'bash') throw new Error('bash tool is disabled');
 *     return input; // can return modified input
 *   },
 *   onAfterToolCall: (name, input, output) => {
 *     auditLog(name, input, output);
 *     return output; // can return modified output
 *   },
 * };
 */
export interface ToolHooks {
  /**
   * Called before a tool executes.
   * Return a (possibly modified) input object, or throw to abort the call.
   */
  onBeforeToolCall?: (name: string, input: any) => any | Promise<any>;
  /**
   * Called after a tool executes.
   * Return a (possibly modified) output value.
   */
  onAfterToolCall?: (name: string, input: any, output: any) => any | Promise<any>;
}

export interface ClarificationRequest {
  id: string;
  question: string;
  context?: string;
  kind?: 'clarification' | 'approval';
  defaultAnswer?: string;
  timeout: number;
}

export interface ToolExecutionContext {
  onClarificationRequest?: (request: ClarificationRequest) => Promise<string>;
  abortSignal?: AbortSignal;
  /** Optional real-time stream hook for shell/command tools (e.g. SSE streaming on VPS). */
  onChunk?: (stream: 'stdout' | 'stderr', text: string) => void;
  runContext?: Record<string, any>;
  /**
   * The AI SDK's id for this specific tool call. Forwarded from
   * `ToolExecutionOptions.toolCallId`. Tools can use this to correlate
   * side-channel streams (e.g. progressive content updates emitted via
   * IPC) with the tool-call frame the renderer is tracking.
   */
  toolCallId?: string;
  /** Host-owned destination; scripts cannot choose this value. */
  resultTarget?: 'model' | 'script';
  parentToolCallId?: string;
  /** Current run's policy-safe tool capability, without model lifecycle steps. */
  nestedTools?: NestedToolExecutor;
  /**
   * The model configuration of the run executing this tool. Tools that start
   * their own model run (sub-agents) inherit it instead of the env default.
   */
  llm?: RunModelConfig;
}

export interface RunModelConfig {
  provider?: LLMProviderFactory;
  model?: string;
  modelType?: ModelType;
  contextWindowTokens?: number;
}

/** A nested model run started by a tool, executed with the engine's hooks. */
export interface ChildRunOptions {
  tools: Record<string, Tool>;
  systemPrompt?: SystemPromptOption;
  maxSteps?: number;
  abortSignal?: AbortSignal;
  /** Parent run context; keeps per-conversation policy (e.g. plan-mode scope) and tracing ids. */
  runContext?: Record<string, any>;
  /** Parent model configuration; engine defaults apply when omitted. */
  llm?: RunModelConfig;
  onText?: (delta: string) => void;
  onReasoning?: (delta: string) => void;
  onToolCall?: (toolCall: any) => void;
  onToolResult?: (toolResult: any) => void;
}

export interface NestedToolExecutor {
  getTools(): Record<string, Tool>;
  executeTool(name: string, input: unknown, context?: ToolExecutionContext, onIntercepted?: () => void): Promise<unknown>;
}

export interface Tool<Input = any, Output = any> {
  name: string;
  description: string;
  inputSchema: FlexibleSchema<Input>;
  outputSchema?: FlexibleSchema<Output>;
  /** true: script eligible by default; false: direct-only; unset: host allowlist. */
  codemode?: boolean;
  allowed_callers?: string[];
  defer_loading?: boolean;
  deferLoading?: boolean;
  execute: (input: Input, context?: ToolExecutionContext) => Promise<Output>;
}

export interface Context {
  messages: ModelMessage[];
}

export interface ILogger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, error?: Error, meta?: Record<string, unknown>): void;
}

// Engine instance, 不能直接暴露实际例子，只能通过插件上下文获取
export interface PulseEngineInstance {
  tools: Record<string, Tool>;
  /**
   * Run a nested model loop with this engine's model defaults and loop hooks
   * (tool policy, offload, tracing). History stays owned by `context`.
   */
  runChild?(context: Context, options: ChildRunOptions): Promise<string>;
}
