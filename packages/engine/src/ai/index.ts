import { generateText, streamText, type ModelMessage, type StepResult, type Tool } from 'ai';
import { DEFAULT_MODEL, COMPACT_SUMMARY_MODEL, OPENAI_REASONING_EFFORT, resolveProvider } from '../config';
import { cachedAsSchema } from '../core/schema-cache.js';
import { generateSystemPrompt } from '../prompt';
import type { Tool as CoderTool, ToolExecutionContext, LLMProviderFactory, SystemPromptOption, ModelType } from '../shared/types';


const openaiProviderOptions = { openai: { store: false, reasoningEffort: OPENAI_REASONING_EFFORT } };
const ANTHROPIC_CACHE_BREAKPOINT = { anthropic: { cacheControl: { type: 'ephemeral' as const } } };

/**
 * Default per-call output token caps.
 *
 * The Vercel AI SDK does NOT pass `maxOutputTokens` automatically — when omitted,
 * Anthropic provider falls back to its protocol default of 4096, which Claude
 * regularly burns entirely on internal thinking tokens, surfacing as
 * `finishReason='length'` with `textLen=0`. We were misdiagnosing that as a
 * context-window overflow and force-compacting the history (see loop.ts), which
 * never helped because the bottleneck was output tokens, not input.
 *
 * Set explicit, generous caps. Anthropic Claude Sonnet 4.x supports up to
 * 64K output tokens; 16K is enough for reasoning + final answer in practice
 * while keeping latency/cost reasonable.
 */
const DEFAULT_MAX_OUTPUT_TOKENS_CLAUDE = Number(process.env.CLAUDE_MAX_OUTPUT_TOKENS ?? 32768);
const DEFAULT_MAX_OUTPUT_TOKENS_OPENAI = Number(process.env.OPENAI_MAX_OUTPUT_TOKENS ?? 16384);

function resolveMaxOutputTokens(modelType?: ModelType): number {
  return modelType === 'claude' ? DEFAULT_MAX_OUTPUT_TOKENS_CLAUDE : DEFAULT_MAX_OUTPUT_TOKENS_OPENAI;
}

/**
 * Provider options for one request. Exported for tests.
 *
 * `promptCacheKey` (OpenAI `prompt_cache_key`) rides ONLY the
 * OpenAI-compatible path: gateways with several upstream accounts/cache nodes
 * route by this key, so a stable value keeps a session's requests on the same
 * cache node (routing affinity, not cache isolation). The Claude path drops it
 * — an unknown option would leak into the request. Anthropic caching is not a
 * call-level option: the SDK only reads `cacheControl` on messages, parts and
 * tools, so breakpoints are placed by `withAnthropicCacheBreakpoints`.
 */
const CLAUDE_PROVIDER_OPTIONS: Record<string, never> = {};

export function resolveProviderOptions(modelType?: ModelType, promptCacheKey?: string) {
  if (modelType === 'claude') {
    return CLAUDE_PROVIDER_OPTIONS;
  }
  if (promptCacheKey) {
    return { openai: { ...openaiProviderOptions.openai, promptCacheKey } };
  }
  return openaiProviderOptions;
}

const GPT_EXPLORATION_CONSTRAINT = `
## File exploration discipline
- Read only the files that are directly required for the current task. Do not speculatively explore the codebase.
- Never read the same file more than once unless you have a specific reason to re-verify changed content.
- Start acting as soon as you have sufficient context; do not keep exploring for completeness or reassurance.
- Prefer targeted reads (specific file you know you need) over broad directory listings.
`.trim();

/** Resolve a SystemPromptOption into a final string. */
const resolveSystemPrompt = (option: SystemPromptOption | undefined): string => {
  if (typeof option === 'string') return option;
  if (typeof option === 'function') return option();
  const base = generateSystemPrompt();
  return option ? `${base}\n\n${option.append}` : base;
};

function withCachedToolSchemas<T extends Record<string, any>>(tools: T): Record<string, Tool> {
  const prepared: Record<string, Tool> = {};
  for (const name in tools) {
    if (!Object.hasOwn(tools, name)) continue;
    const t = tools[name];
    prepared[name] = t && typeof t === 'object' && 'inputSchema' in t
      ? { ...t, inputSchema: cachedAsSchema(t.inputSchema) } as Tool
      : t as Tool;
  }
  return prepared;
}


export const generateTextAI = (
  messages: ModelMessage[],
  tools: Record<string, Tool>,
  options?: { provider?: LLMProviderFactory; model?: string; modelType?: ModelType; systemPrompt?: SystemPromptOption }
) => {
  const provider = resolveProvider(options?.provider, options?.modelType);
  const model = options?.model ?? DEFAULT_MODEL;

  return generateText({
    model: provider(model),
    system: resolveSystemPrompt(options?.systemPrompt),
    messages,
    tools: withCachedToolSchemas(tools),
    providerOptions: resolveProviderOptions(options?.modelType),
    maxOutputTokens: resolveMaxOutputTokens(options?.modelType),
  }) as unknown as ReturnType<typeof generateText> & { steps: StepResult<any>[]; finishReason: string };
}

export interface StreamOptions {
  abortSignal?: AbortSignal;
  onStepFinish?: (event: StepResult<any>) => void;
  onChunk?: (event: { chunk: any }) => void;
  onError?: (event: { error: unknown }) => void;
  toolExecutionContext?: ToolExecutionContext;
  /** Custom LLM provider. Falls back to the default CoderAI provider when not set. */
  provider?: LLMProviderFactory;
  /** Model name to pass to the provider. Falls back to DEFAULT_MODEL when not set. */
  model?: string;
  /** Provider type hint. When set to 'claude', system messages in history are consolidated. */
  modelType?: ModelType;
  /** Custom system prompt. See SystemPromptOption for the three supported forms. */
  systemPrompt?: SystemPromptOption;
  /** Stable per-session cache-routing key, sent as OpenAI `prompt_cache_key`. See resolveProviderOptions. */
  promptCacheKey?: string;
}

/**
 * Wraps tools to inject ToolExecutionContext before execution
 */
export const wrapToolsWithContext = (
  tools: Record<string, CoderTool>,
  context?: ToolExecutionContext
): Record<string, Tool> => {
  const wrappedTools: Record<string, Tool> = {};

  for (const name in tools) {
    if (!Object.hasOwn(tools, name)) continue;
    const t = tools[name];
    wrappedTools[name] = {
      ...t,
      inputSchema: cachedAsSchema(t.inputSchema),
      execute: async (input: any, options?: any) => {
        // Forward the AI SDK's toolCallId so tools can stream side-channel
        // updates that the renderer correlates back to the tool-call frame.
        return await t.execute(input, { ...context, toolCallId: options?.toolCallId });
      }
    } as Tool;
  }

  return wrappedTools;
};

/**
 * Place Anthropic prompt-cache breakpoints where the SDK reads them. Anthropic
 * orders the cache prefix tools -> system -> messages, so one breakpoint on
 * the system message covers tools and system, and one on the newest message
 * lets the next step reuse the whole history. Two of the four allowed
 * breakpoints; history objects are copied, never mutated.
 */
export function withAnthropicCacheBreakpoints(system: string, messages: ModelMessage[]): ModelMessage[] {
  const cached: ModelMessage[] = [
    { role: 'system', content: system, providerOptions: ANTHROPIC_CACHE_BREAKPOINT },
    ...messages,
  ];
  const lastIndex = cached.length - 1;
  if (lastIndex > 0) {
    const last = cached[lastIndex];
    cached[lastIndex] = {
      ...last,
      providerOptions: { ...last.providerOptions, ...ANTHROPIC_CACHE_BREAKPOINT },
    } as ModelMessage;
  }
  return cached;
}

export const streamTextAI = (messages: ModelMessage[], tools: Record<string, CoderTool>, options?: StreamOptions) => {
  const provider = resolveProvider(options?.provider, options?.modelType);
  const model = options?.model ?? DEFAULT_MODEL;

  // Wrap tools with execution context and cached JSON Schema conversion
  const wrappedTools = options?.toolExecutionContext
    ? wrapToolsWithContext(tools, options.toolExecutionContext)
    : withCachedToolSchemas(tools);

  // Extract system-role messages from history and merge into system prompt.
  // Anthropic does not allow multiple system messages interleaved with user/assistant turns.
  const extraSystemParts: string[] = [];
  const filteredMessages = options?.modelType === 'claude'
    ? messages.filter((m) => {
        if (m.role !== 'system') return true;
        const raw = m.content as unknown;
        const text = typeof raw === 'string'
          ? raw
          : Array.isArray(raw)
            ? (raw as any[]).filter((p) => p.type === 'text').map((p) => p.text).join('\n')
            : '';
        if (text) extraSystemParts.push(text);
        return false;
      })
    : messages;

  const baseSystemPrompt = resolveSystemPrompt(options?.systemPrompt);
  const gptExtra = options?.modelType !== 'claude' ? `\n\n${GPT_EXPLORATION_CONSTRAINT}` : '';
  const finalSystemPrompt = extraSystemParts.length > 0
    ? `${baseSystemPrompt}${gptExtra}\n\n${extraSystemParts.join('\n\n')}`
    : `${baseSystemPrompt}${gptExtra}`;

  const isClaude = options?.modelType === 'claude';

  return streamText({
    model: provider(model),
    ...(isClaude
      ? { messages: withAnthropicCacheBreakpoints(finalSystemPrompt, filteredMessages) }
      : { system: finalSystemPrompt, messages: filteredMessages }),
    tools: wrappedTools as Record<string, Tool>,
    providerOptions: resolveProviderOptions(options?.modelType, options?.promptCacheKey),
    maxOutputTokens: resolveMaxOutputTokens(options?.modelType),
    abortSignal: options?.abortSignal,
    onStepFinish: options?.onStepFinish,
    onChunk: options?.onChunk,
    onError: options?.onError,
  }) as unknown as ReturnType<typeof streamText> & { steps: StepResult<any>[]; finishReason: string };
}

/** Default summary output cap; compaction passes one scaled to the window. */
const SUMMARY_DEFAULT_OUTPUT_TOKENS = 4000;

export const summarizeMessages = async (
  messages: ModelMessage[],
  options?: {
    maxOutputTokens?: number;
    provider?: LLMProviderFactory;
    model?: string;
    modelType?: ModelType;
    abortSignal?: AbortSignal;
  }
): Promise<string> => {
  const provider = resolveProvider(options?.provider, options?.modelType);
  // An explicit COMPACT_SUMMARY_MODEL is an operator override; otherwise
  // summarize with the run's own model so the provider can serve it.
  const model = COMPACT_SUMMARY_MODEL ?? options?.model ?? DEFAULT_MODEL;
  const SUMMARY_SYSTEM_PROMPT =
    '你是负责压缩对话上下文的助手。请基于给定历史消息，提炼关键事实与决策，避免臆测或扩展。';

  const SUMMARY_USER_PROMPT = [
    '请将以上对话压缩为以下格式，使用对话的主要语言：',
    '[COMPACTED_CONTEXT]',
    '- 目标: ...',
    '- 进展: ...',
    '- 关键结果: ...',
    '- 文件与变更: ...',
    '- 关键片段: "..." / `...` / "..."',
    '- 待确认: ...',
    '',
    '要求：内容简洁准确，不要编造。',
  ].join('\n');

  const result = await generateText({
    model: provider(model),
    system: SUMMARY_SYSTEM_PROMPT,
    messages: [
      ...messages,
      { role: 'user', content: SUMMARY_USER_PROMPT },
    ],
    maxOutputTokens: options?.maxOutputTokens ?? SUMMARY_DEFAULT_OUTPUT_TOKENS,
    providerOptions: resolveProviderOptions(options?.modelType),
    abortSignal: options?.abortSignal,
  });

  return result.text ?? '';
}
