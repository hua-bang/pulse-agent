import type { EnginePlugin, EnginePluginContext } from '../../plugin/EnginePlugin';
import type { ModelMessage } from 'ai';
import type { SystemPromptOption, Tool } from '../../shared/types';
import { CONTEXT_WINDOW_TOKENS } from '../../config/index.js';
import { estimateTextTokens } from '../../context/estimate.js';
import { cachedAsSchema } from '../../core/schema-cache.js';
import { z } from 'zod';
import {
  buildToolSearchReferenceResult,
  buildToolSearchSummary,
  filterImmediateTools,
  getSearchableToolCatalog,
  searchToolsBm25,
  searchToolsRegex,
  type ToolSearchVariant,
} from './utils';

type ToolSearchResultPayload = {
  type: 'tool_search_tool_search_result';
  tool_references: Array<{ type: 'tool_reference'; tool_name: string }>;
};

type ToolSearchConfig = {
  enabled: boolean;
  variant: ToolSearchVariant;
  limit: number;
  candidates: number;
  maxRegexQueryLength: number;
  exposeSummary: boolean;
  /**
   * Auto threshold (percent of the context window). Mirrors Claude Code's
   * `ENABLE_TOOL_SEARCH=auto`: when the serialized schemas of all deferred
   * tools total LESS than this fraction of the context window, the plugin
   * loads every deferred tool upfront (tools list stays constant → prompt
   * cache stays warm, no search round-trips, tools directly debuggable).
   * At or above the threshold it falls back to defer + tool search
   * (search → load → direct call). Set 0 to force search always.
   */
  threshold: number;
};

const DEFAULT_CONFIG: ToolSearchConfig = {
  enabled: true,
  variant: 'bm25',
  limit: 10,
  candidates: 20,
  maxRegexQueryLength: 200,
  exposeSummary: true,
  threshold: 10,
};

const TOOL_SEARCH_SERVICE_NAME = 'toolSearchService';

const parseBoolean = (value: string | undefined, fallback: boolean): boolean => {
  if (value === undefined) {
    return fallback;
  }
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
};

const parseNumber = (value: string | undefined, fallback: number): number => {
  if (!value) {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
};

const VALID_VARIANTS: ToolSearchVariant[] = ['regex', 'bm25'];

const buildConfig = (): ToolSearchConfig => {
  const rawVariant = process.env.PULSE_CODER_TOOL_SEARCH_VARIANT;
  const variant = VALID_VARIANTS.includes(rawVariant as ToolSearchVariant)
    ? (rawVariant as ToolSearchVariant)
    : DEFAULT_CONFIG.variant;

  const rawThreshold = Number(process.env.PULSE_CODER_TOOL_SEARCH_THRESHOLD);
  const threshold = Number.isFinite(rawThreshold) && rawThreshold >= 0 && rawThreshold <= 100
    ? rawThreshold
    : DEFAULT_CONFIG.threshold;

  return {
    enabled: parseBoolean(process.env.PULSE_CODER_TOOL_SEARCH_ENABLED, DEFAULT_CONFIG.enabled),
    variant,
    limit: parseNumber(process.env.PULSE_CODER_TOOL_SEARCH_LIMIT, DEFAULT_CONFIG.limit),
    candidates: parseNumber(process.env.PULSE_CODER_TOOL_SEARCH_CANDIDATES, DEFAULT_CONFIG.candidates),
    maxRegexQueryLength: parseNumber(
      process.env.PULSE_CODER_TOOL_SEARCH_MAX_REGEX_LENGTH,
      DEFAULT_CONFIG.maxRegexQueryLength
    ),
    exposeSummary: parseBoolean(process.env.PULSE_CODER_TOOL_SEARCH_SUMMARY, DEFAULT_CONFIG.exposeSummary),
    threshold,
  };
};

interface DeferredTokenCacheEntry {
  name: string;
  description: string;
  tokens: number;
}

const deferredTokenCache = new WeakMap<object, DeferredTokenCacheEntry>();

/**
 * Serialize every deferred tool the way the Anthropic provider would (name,
 * description, input_schema) and estimate its token cost. Used by the auto
 * threshold to decide upfront vs defer+search.
 */
function measureDeferredTokens(tools: Record<string, Tool>): number {
  let total = 0;
  for (const [name, tool] of Object.entries(tools)) {
    if (!(tool.defer_loading || tool.deferLoading)) {
      continue;
    }
    const description = tool.description ?? '';
    const schemaKey = tool.inputSchema && typeof tool.inputSchema === 'object'
      ? (tool.inputSchema as object)
      : undefined;
    if (schemaKey) {
      const cached = deferredTokenCache.get(schemaKey);
      if (cached && cached.name === name && cached.description === description) {
        total += cached.tokens;
        continue;
      }
    }
    try {
      const schema = cachedAsSchema(tool.inputSchema);
      const serialized = JSON.stringify({
        name,
        description,
        input_schema: schema.jsonSchema,
      });
      const tokens = estimateTextTokens(serialized);
      if (schemaKey) {
        deferredTokenCache.set(schemaKey, { name, description, tokens });
      }
      total += tokens;
    } catch {
      // A tool whose schema cannot be serialized is treated as zero-cost; the
      // threshold is a heuristic, not a hard gate.
    }
  }
  return total;
}

const searchToolSchema = z.object({
  query: z.string().describe('Query string for tool search'),
  limit: z.number().optional().describe('Maximum number of tools to return'),
});

type SearchToolInput = z.infer<typeof searchToolSchema>;

function selectSearchTools(tools: Record<string, Tool>): Record<string, Tool> {
  return getSearchableToolCatalog(tools);
}

function buildSearchResult(
  tools: Record<string, Tool>,
  input: SearchToolInput,
  variant: ToolSearchVariant,
  config: ToolSearchConfig
): ToolSearchResultPayload {
  const effectiveLimit = input.limit ?? config.limit;
  const effectiveCatalog = getSearchableToolCatalog(tools);

  if (variant === 'regex') {
    const query = input.query;
    if (query.length > config.maxRegexQueryLength) {
      throw new Error(`Regex query exceeds ${config.maxRegexQueryLength} characters`);
    }
    const matches = searchToolsRegex(effectiveCatalog, query, { limit: effectiveLimit });
    return buildToolSearchReferenceResult(matches, { limit: effectiveLimit });
  }

  const matches = searchToolsBm25(effectiveCatalog, input.query, {
    limit: effectiveLimit,
    candidates: config.candidates,
  });
  return buildToolSearchReferenceResult(matches, { limit: effectiveLimit });
}

function createRegexTool(context: EnginePluginContext, config: ToolSearchConfig): Tool<SearchToolInput, ToolSearchResultPayload> {
  return {
    name: 'tool_search_tool_regex',
    description: 'Search available tools using a Python-style regex query.',
    inputSchema: searchToolSchema,
    execute: async (input: SearchToolInput, executionContext) => {
      const tools = executionContext?.nestedTools?.getTools() ?? context.getEngineInstance().tools;
      return buildSearchResult(tools, input, 'regex', config);
    },
  };
}

function createBm25Tool(context: EnginePluginContext, config: ToolSearchConfig): Tool<SearchToolInput, ToolSearchResultPayload> {
  return {
    name: 'tool_search_tool_bm25',
    description: 'Search available tools using natural language queries.',
    inputSchema: searchToolSchema,
    execute: async (input: SearchToolInput, executionContext) => {
      const tools = executionContext?.nestedTools?.getTools() ?? context.getEngineInstance().tools;
      return buildSearchResult(tools, input, 'bm25', config);
    },
  };
}

function buildToolSearchSystemAppend(tools: Record<string, Tool>, config: ToolSearchConfig): string {
  const lines: string[] = [
    'Tool search is available for deferred tools.',
    'Use tool_search_tool_bm25 for natural language queries, or tool_search_tool_regex for regex.',
    'Deferred tools are not listed explicitly; use tool search and call tools by name after discovery.',
  ];

  if (config.exposeSummary) {
    lines.push(buildToolSearchSummary(tools));
  }

  return lines.join('\n');
}

class ToolSearchService {
  private readonly config: ToolSearchConfig;
  private readonly logger: EnginePluginContext['logger'];
  /**
   * Discovered tools per run history. One Engine serves concurrent runs
   * (remote-server shares a single instance across users), so this state must
   * never be engine-global: a new run must not clear another run's tools.
   */
  private readonly loadedToolNames = new WeakMap<object, Set<string>>();

  constructor(config: ToolSearchConfig, logger: EnginePluginContext['logger']) {
    this.config = config;
    this.logger = logger;
  }

  getConfig(): ToolSearchConfig {
    return this.config;
  }

  buildSystemPrompt(tools: Record<string, Tool>): string {
    return buildToolSearchSystemAppend(tools, this.config);
  }

  splitTools(tools: Record<string, Tool>): { immediate: Record<string, Tool>; deferred: Record<string, Tool> } {
    return {
      immediate: filterImmediateTools(tools),
      deferred: selectSearchTools(tools),
    };
  }

  private loadedFor(scope: object): Set<string> {
    let names = this.loadedToolNames.get(scope);
    if (!names) {
      names = new Set<string>();
      this.loadedToolNames.set(scope, names);
    }
    return names;
  }

  getLoadedTools(tools: Record<string, Tool>, scope: object): Record<string, Tool> {
    const loaded: Record<string, Tool> = {};
    for (const name of this.loadedFor(scope)) {
      const tool = tools[name];
      if (tool) {
        loaded[name] = tool;
      }
    }
    return loaded;
  }

  addLoadedTools(toolNames: string[], scope: object): string[] {
    const loadedNames = this.loadedFor(scope);
    const added: string[] = [];
    for (const name of toolNames) {
      if (!name || loadedNames.has(name)) {
        continue;
      }
      loadedNames.add(name);
      added.push(name);
    }
    return added;
  }

  resetLoadedTools(scope: object): void {
    this.loadedToolNames.delete(scope);
  }
}

function appendSystemPrompt(base: SystemPromptOption | undefined, append: string): SystemPromptOption {
  if (!append.trim()) {
    return base ?? { append: '' };
  }

  if (!base) {
    return { append };
  }

  if (typeof base === 'string') {
    return `${base}\n\n${append}`;
  }

  if (typeof base === 'function') {
    return () => `${base()}\n\n${append}`;
  }

  const currentAppend = base.append.trim();
  return {
    append: currentAppend ? `${currentAppend}\n\n${append}` : append,
  };
}

function extractToolReferences(messages: ModelMessage[]): string[] {
  if (!messages.length) {
    return [];
  }

  const latest = messages[messages.length - 1];
  if (!latest || latest.role !== 'tool') {
    return [];
  }

  if (!Array.isArray(latest.content)) {
    return [];
  }

  const references: string[] = [];
  for (const part of latest.content) {
    if (!part || typeof part !== 'object') {
      continue;
    }

    const type = (part as { type?: string }).type;
    if (type !== 'tool-result') {
      continue;
    }

    const result = (part as { output?: any }).output?.value as { tool_references?: Array<{ tool_name?: string }> } | undefined;
    const toolReferences = result?.tool_references;
    if (!Array.isArray(toolReferences)) {
      continue;
    }

    for (const ref of toolReferences) {
      const toolName = ref?.tool_name;
      if (!toolName) {
        continue;
      }
      references.push(toolName);
    }
  }

  return references;
}

export const builtInToolSearchPlugin: EnginePlugin = {
  name: 'pulse-coder-engine/built-in-tool-search',
  version: '0.1.0',
  async initialize(context: EnginePluginContext) {
    const config = buildConfig();
    if (!config.enabled) {
      context.logger.info('[ToolSearch] Disabled via config');
      return;
    }

    const regexTool = createRegexTool(context, config);
    const bm25Tool = createBm25Tool(context, config);

    context.registerTool(regexTool.name, regexTool);
    context.registerTool(bm25Tool.name, bm25Tool);

    const service = new ToolSearchService(config, context.logger);
    context.registerService(TOOL_SEARCH_SERVICE_NAME, service);

    context.registerHook('beforeRun', ({ context: runHistory }) => {
      service.resetLoadedTools(runHistory);
    });

    context.registerHook('prepareToolPresentation', ({ context: runHistory, tools, systemPrompt }) => {
      const toolSearchService = context.getService<ToolSearchService>(TOOL_SEARCH_SERVICE_NAME) ?? service;

      // Auto threshold: when deferred schemas fit comfortably in the context
      // window, load them ALL upfront — the tools list then stays constant,
      // the prompt prefix stays cacheable, there are no search round-trips,
      // and every tool is directly debuggable in the host UI.
      const thresholdTokens = Math.floor(CONTEXT_WINDOW_TOKENS * config.threshold / 100);
      const deferredTokens = measureDeferredTokens(tools);
      const useUpfront = config.threshold > 0 && deferredTokens < thresholdTokens;

      if (useUpfront) {
        // Keep the deferred tools visible (tool list stays constant) and hide
        // the search tools: the model sees every tool directly and has no
        // reason to search. This is the Claude Code `auto` threshold path.
        const upfrontTools: Record<string, Tool> = {};
        for (const [name, tool] of Object.entries(tools)) {
          if (name !== regexTool.name && name !== bm25Tool.name) {
            upfrontTools[name] = tool;
          }
        }
        return { tools: upfrontTools };
      }

      // Defer + search: immediate tools stay, search tools are exposed,
      // previously-loaded deferred tools are injected back into the top level.
      const split = toolSearchService.splitTools(tools);
      const loadedTools = toolSearchService.getLoadedTools(tools, runHistory);
      const nextPrompt = appendSystemPrompt(systemPrompt, toolSearchService.buildSystemPrompt(tools));

      return {
        tools: {
          ...split.immediate,
          ...loadedTools,
          ...(tools[regexTool.name] ? { [regexTool.name]: tools[regexTool.name] } : {}),
          ...(tools[bm25Tool.name] ? { [bm25Tool.name]: tools[bm25Tool.name] } : {}),
        },
        systemPrompt: nextPrompt,
      };
    });

    // External model harnesses do not append results to Engine's transcript,
    // so load discovered tools at the shared execution boundary as well.
    context.registerHook('afterToolCall', ({ context: runHistory, name, output }) => {
      if (!runHistory || (name !== regexTool.name && name !== bm25Tool.name)) return;
      const references = (output as ToolSearchResultPayload | undefined)?.tool_references;
      if (!Array.isArray(references)) return;
      service.addLoadedTools(references.map(reference => reference.tool_name), runHistory);
    });

    // Track which deferred tools the model discovered so the next prepareToolPresentation
    // can inject them back into the top-level tool list (defer + search path).
    // No system message is appended: announcing tools via message history would
    // mutate the prompt prefix every turn and defeat provider prompt caching.
    context.registerHook('afterLLMCall', ({ context: runContext, finishReason }) => {
      if (finishReason !== 'tool-calls') {
        return;
      }

      const references = extractToolReferences(runContext.messages);
      if (references.length === 0) {
        return;
      }

      service.addLoadedTools(references, runContext);
    });

    context.logger.info('[ToolSearch] Built-in tool search plugin initialized', {
      variant: config.variant,
      limit: config.limit,
      candidates: config.candidates,
      threshold: config.threshold,
      contextWindowTokens: CONTEXT_WINDOW_TOKENS,
    });
  },
};

export default builtInToolSearchPlugin;
