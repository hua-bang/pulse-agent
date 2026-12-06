import type { EventEmitter } from 'events';
import type { ChildRunOptions, Context, Tool, ToolExecutionContext, LLMProviderFactory, SystemPromptOption, ToolHooks, ILogger, PulseEngineInstance, ModelType } from './shared/types';
import type { LoopOptions, LoopHooks } from './core/loop';
import type { EnginePluginLoadOptions } from './plugin/EnginePlugin.js';
import type { UserConfigPluginLoadOptions } from './plugin/UserConfigPlugin.js';
import type { PlanMode, PlanModeService } from './built-in/index.js';

import { loop } from './core/loop.js';
import { createNestedToolExecutor, executeToolWithHooks, prepareToolPresentation } from './core/tool-execution.js';
import { maybeCompactContext } from './context/index.js';
import { BuiltinToolsMap } from './tools/index.js';
import { PluginManager } from './plugin/PluginManager.js';
import { builtInPlugins } from './built-in/index.js';
import { buildProvider } from './config/index.js';

export interface EngineToolSession {
  /** Post-beforeRun registry, including tools that are currently deferred. */
  getRegisteredTools(): Record<string, Tool>;
  /** Current policy-filtered tools visible to the external model harness. */
  getTools(): Record<string, Tool>;
  /** Current policy-adjusted prompt for the external model harness. */
  getSystemPrompt(): SystemPromptOption | undefined;
  /** Execute a currently visible tool and advance per-step policy state. */
  executeTool(name: string, input: unknown, toolContext?: ToolExecutionContext): Promise<unknown>;
  /** Execute a post-beforeRun registered tool, bypassing only model-presentation filtering. */
  executeRegisteredTool(name: string, input: unknown, toolContext?: ToolExecutionContext): Promise<unknown>;
  /** Close outstanding model/plugin lifecycle hooks. Idempotent. */
  dispose(result?: string): Promise<void>;
}

/**
 * 引擎配置选项
 */
export interface EngineOptions {
  // 引擎插件配置
  enginePlugins?: EnginePluginLoadOptions;

  /**
   * @deprecated Ignored. The declarative user-config loader never applied
   * anything and was removed; working config lives in `.pulse-coder/mcp.json`,
   * `.pulse-coder/agents/`, `.pulse-coder/skills/` and engine plugins.
   */
  userConfigPlugins?: UserConfigPluginLoadOptions;

  // 是否禁用内置插件（默认启用）
  disableBuiltInPlugins?: boolean;

  /**
   * Host-selected built-in tool set. Omit to use every engine built-in tool.
   * Passing an empty object disables built-in tools while preserving plugin
   * tools and the higher-priority `tools` layer.
   *
   * This is intentionally a replacement rather than a blocklist: hosts with a
   * narrower trust boundary can opt in only the capabilities they reviewed.
   */
  builtInTools?: Record<string, Tool>;

  // 全局配置
  config?: Record<string, any>;

  /**
   * 自定义 LLM Provider。
   * 接收模型名称，返回 Vercel AI SDK LanguageModel 实例。
   * 未设置时使用环境变量配置的默认 Provider（OpenAI / Anthropic）。
   *
   * @example
   * import { createOpenAI } from '@ai-sdk/openai';
   * const engine = new Engine({
   *   llmProvider: createOpenAI({ apiKey: 'sk-...', baseURL: 'https://my-proxy/v1' }).chat,
   *   model: 'gpt-4o',
   * });
   */
  llmProvider?: LLMProviderFactory;

  /**
   * Named provider type. Convenience alternative to `llmProvider` — engine will construct
   * the SDK adapter from environment variables automatically.
   * Ignored when `llmProvider` is set explicitly.
   * - `'openai'` → OPENAI_API_KEY / OPENAI_API_URL
   * - `'claude'` → ANTHROPIC_API_KEY / ANTHROPIC_API_URL
   */
  modelType?: ModelType;

  /**
   * 模型名称，传递给 llmProvider。未设置时使用 DEFAULT_MODEL。
   */
  model?: string;

  /**
   * 直接注册自定义工具，无需创建 EnginePlugin。
   * 这些工具会与内置工具以及插件注册的工具合并。
   * 若与内置工具同名，自定义工具优先级更高。
   *
   * @example
   * import { z } from 'zod';
   * const engine = new Engine({
   *   tools: {
   *     myTool: {
   *       name: 'myTool',
   *       description: '查询内部数据库',
   *       inputSchema: z.object({ query: z.string() }),
   *       execute: async ({ query }) => fetchFromDB(query),
   *     },
   *   },
   * });
   */
  tools?: Record<string, Tool>;

  /**
   * 自定义 System Prompt，三种形式：
   * - `string` — 完全替换内置 prompt
   * - `() => string` — 工厂函数，每次请求调用（支持动态 prompt）
   * - `{ append: string }` — 在内置 prompt 末尾追加业务上下文
   *
   * @example
   * const engine = new Engine({
   *   systemPrompt: { append: '公司规范：所有变量使用 camelCase。禁止使用 any 类型。' },
   * });
   */
  systemPrompt?: SystemPromptOption;

  /**
   * Tool 执行钩子，在每次工具调用前/后触发。
   * - `onBeforeToolCall` 可以修改入参，或抛错来拦截调用。
   * - `onAfterToolCall` 可以修改返回值（如脱敏、截断）。
   *
   * Backward-compatible shorthand — internally converted to
   * beforeToolCall / afterToolCall engine hooks.
   *
   * @example
   * const engine = new Engine({
   *   hooks: {
   *     onBeforeToolCall: (name, input) => {
   *       if (name === 'bash') throw new Error('bash 工具已被禁用');
   *     },
   *     onAfterToolCall: (name, input, output) => {
   *       auditLogger.log({ name, input, output });
   *       return output;
   *     },
   *   },
   * });
   */
  hooks?: ToolHooks;

  /**
   * 自定义日志实现。未设置时使用 console.*。
   * 兼容 winston / pino 等主流日志库。
   *
   * @example
   * import pino from 'pino';
   * const logger = pino();
   * const engine = new Engine({ logger });
   */
  logger?: ILogger;
}

/**
 * 重构后的引擎类
 * 自动包含内置插件，支持可选禁用
 */
export class Engine {
  private pluginManager: PluginManager;
  private tools: Record<string, any>;
  private options: EngineOptions = {};

  get instance(): PulseEngineInstance {
    return {
      tools: this.tools,
      runChild: (context, options) => this.runChild(context, options),
    };
  }

  /**
   * Nested run for tools such as sub-agents: same provider/model resolution
   * and loop hooks as `run()`, so tool policy, offload and tracing apply
   * inside the child. Run-level hooks (`beforeRun`/`afterRun`) stay with the
   * parent run.
   */
  private async runChild(context: Context, options: ChildRunOptions): Promise<string> {
    return await loop(context, {
      ...this.resolveModelConfig(options.llm),
      contextWindowTokens: options.llm?.contextWindowTokens,
      tools: options.tools,
      systemPrompt: options.systemPrompt,
      maxSteps: options.maxSteps,
      abortSignal: options.abortSignal,
      runContext: options.runContext,
      hooks: this.collectLoopHooks(),
      onText: options.onText,
      onToolCall: options.onToolCall,
      onToolResult: options.onToolResult,
      onResponse: (messages) => {
        context.messages.push(...messages);
      },
    });
  }

  /**
   * Shared EventEmitter used by built-in plugins (plan-mode events,
   * hook timing, ...). Hosts can subscribe to surface events to the user.
   */
  get events(): EventEmitter {
    return this.pluginManager.getEvents();
  }

  constructor(options?: EngineOptions) {
    this.tools = { ...(options?.builtInTools ?? BuiltinToolsMap) };
    this.pluginManager = new PluginManager(() => this.instance, options?.logger);

    // One config store: plugins read EngineOptions.config through ctx.getConfig.
    for (const [key, value] of Object.entries(options?.config ?? {})) {
      this.pluginManager.setConfig(key, value);
    }
    this.options = options || {};
  }



  /**
   * 初始化引擎和插件系统
   * 自动包含内置插件
   */
  async initialize(): Promise<void> {
    const log = this.options.logger ?? console;
    log.info('Initializing engine...');

    // 准备插件列表：内置插件 + 用户配置插件
    const allEnginePlugins = this.prepareEnginePlugins();

    // 插件管理器会自动处理加载顺序
    await this.pluginManager.initialize({
      enginePlugins: {
        ...allEnginePlugins
      },
    });

    // 合并插件工具到引擎工具库
    const pluginTools = this.pluginManager.getTools();
    this.tools = { ...this.tools, ...pluginTools };

    // 合并业务方直接传入的自定义工具（优先级最高，可覆盖内置工具）
    if (this.options.tools) {
      this.tools = { ...this.tools, ...this.options.tools };
    }
  }

  /**
   * 准备引擎插件列表（包含内置插件）
   */
  private prepareEnginePlugins(): EnginePluginLoadOptions {
    const userPlugins = this.options.enginePlugins || {};

    // 如果用户禁用了内置插件，只返回用户插件
    if (this.options.disableBuiltInPlugins) {
      return userPlugins;
    }

    // 合并内置插件和用户插件
    const builtInPluginList = [...builtInPlugins];
    const userPluginList = userPlugins.plugins || [];

    return {
      plugins: [...builtInPluginList, ...userPluginList],
      dirs: userPlugins.dirs || ['.pulse-coder/engine-plugins', '.coder/engine-plugins', '~/.pulse-coder/engine-plugins', '~/.coder/engine-plugins'],
      scan: userPlugins.scan !== false // 默认启用扫描
    };
  }

  /**
   * Collect all hooks for a given loop invocation.
   * Merges plugin hooks with the legacy EngineOptions.hooks (ToolHooks).
   */
  private collectLoopHooks(): LoopHooks {
    const loopHooks: LoopHooks = {
      beforeLLMCall: this.pluginManager.getHooks('beforeLLMCall'),
      prepareToolPresentation: this.pluginManager.getHooks('prepareToolPresentation'),
      afterLLMCall: this.pluginManager.getHooks('afterLLMCall'),
      beforeToolCall: [...this.pluginManager.getHooks('beforeToolCall')],
      afterToolCall: [...this.pluginManager.getHooks('afterToolCall')],
      onToolError: this.pluginManager.getHooks('onToolError'),
      onToolCall: this.pluginManager.getHooks('onToolCall'),
      onCompacted: this.pluginManager.getHooks('onCompacted'),
    };

    // Convert legacy EngineOptions.hooks (ToolHooks) to hook entries
    const legacyHooks = this.options.hooks;
    if (legacyHooks?.onBeforeToolCall) {
      const legacyBefore = legacyHooks.onBeforeToolCall;
      loopHooks.beforeToolCall!.push(async ({ name, input }) => {
        const modified = await legacyBefore(name, input);
        return modified !== undefined ? { input: modified } : undefined;
      });
    }
    if (legacyHooks?.onAfterToolCall) {
      const legacyAfter = legacyHooks.onAfterToolCall;
      loopHooks.afterToolCall!.push(async ({ name, input, output }) => {
        const modified = await legacyAfter(name, input, output);
        return modified !== undefined ? { output: modified } : undefined;
      });
    }

    return loopHooks;
  }

  /**
   * 运行AI循环
   */
  async run(context: Context, options?: LoopOptions): Promise<string> {
    let systemPrompt = options?.systemPrompt ?? this.options.systemPrompt;
    let tools = options?.tools ? { ...this.tools, ...options.tools } : { ...this.tools };
    let resultText = '';
    let runFailed = false;
    let runError: unknown;

    try {
      // --- beforeRun hooks ---
      const beforeRunHooks = this.pluginManager.getHooks('beforeRun');
      for (const hook of beforeRunHooks) {
        const result = await hook({ context, systemPrompt, tools, runContext: options?.runContext, model: options?.model ?? this.options.model });
        if (result) {
          if ('systemPrompt' in result && result.systemPrompt !== undefined) {
            systemPrompt = result.systemPrompt;
          }
          if ('tools' in result && result.tools !== undefined) {
            tools = result.tools;
          }
        }
      }

      // Collect all hook arrays for the loop
      const loopHooks = this.collectLoopHooks();

      resultText = await loop(context, {
        ...options,
        tools,
        ...this.resolveModelConfig(options),
        systemPrompt,
        hooks: loopHooks,
        onToolCall: (toolCall) => {
          options?.onToolCall?.(toolCall);
        },
        onClarificationRequest: options?.onClarificationRequest,
      });
    } catch (error) {
      runFailed = true;
      runError = error;
    }

    // --- afterRun hooks ---
    try {
      const afterRunHooks = this.pluginManager.getHooks('afterRun');
      for (const hook of afterRunHooks) {
        await hook({ context, result: resultText });
      }
    } catch (hookError) {
      if (!runFailed) throw hookError;
      (this.options.logger ?? console).warn(
        '[Engine] afterRun hook failed while preserving the run error',
        { hookError },
      );
    }

    if (runFailed) throw runError;
    return resultText;
  }

  /**
   * 手动触发上下文压缩
   * 默认复用 Engine 初始化时配置的 provider/model
   */
  async compactContext(
    context: Context,
    options?: {
      force?: boolean;
      provider?: LLMProviderFactory;
      model?: string;
      modelType?: ModelType;
      contextWindowTokens?: number;
      onStart?: (info: { beforeMessageCount: number; beforeEstimatedTokens: number }) => void;
      abortSignal?: AbortSignal;
    }
  ): Promise<{ didCompact: boolean; reason?: string; newMessages?: Context['messages'] }> {
    return await maybeCompactContext(context, {
      force: options?.force,
      ...this.resolveModelConfig(options),
      contextWindowTokens: options?.contextWindowTokens,
      onStart: options?.onStart,
      abortSignal: options?.abortSignal,
    });
  }

  /**
   * Single resolution point for provider/model/modelType. Per-call values win
   * over constructor defaults; a per-call `modelType` without a `provider`
   * builds that type's env provider instead of inheriting a constructor
   * factory for a different type. `modelType` always travels with the
   * provider so Claude-specific request shaping is never lost.
   */
  private resolveModelConfig(options?: { provider?: LLMProviderFactory; model?: string; modelType?: ModelType }): {
    provider?: LLMProviderFactory;
    model?: string;
    modelType?: ModelType;
  } {
    const modelType = options?.modelType ?? this.options.modelType;
    const provider = options?.provider
      ?? (options?.modelType ? buildProvider(options.modelType) : undefined)
      ?? this.options.llmProvider
      ?? (this.options.modelType ? buildProvider(this.options.modelType) : undefined);
    return { provider, model: options?.model ?? this.options.model, modelType };
  }

  /**
   * Release plugin resources (MCP child processes and connections, watchers)
   * by calling each plugin's `destroy` in reverse initialization order.
   * Idempotent. Do not run the engine after disposing it.
   */
  async dispose(): Promise<void> {
    await this.pluginManager.destroy();
  }

  /**
   * 获取插件状态
   */
  getPluginStatus() {
    return this.pluginManager.getStatus();
  }

  /**
   * 获取工具
   */
  getTools(): Record<string, any> {
    return { ...this.tools };
  }

  /**
   * Create a policy-aware tool session for an external model harness.
   * beforeRun runs once; beforeLLMCall filters the visible table initially and
   * after every tool result. This preserves deferred loading, PTC filtering,
   * dynamic skill descriptions, and the normal tool hook boundary.
   */
  async createToolSession(
    context: Context,
    options: {
      runContext?: Record<string, any>;
      model?: string;
      systemPrompt?: SystemPromptOption;
    } = {},
  ): Promise<EngineToolSession> {
    const policyContext: Context = { ...context, messages: [...context.messages] };
    let tools: Record<string, Tool> = { ...this.tools };
    let systemPrompt = options.systemPrompt ?? this.options.systemPrompt;
    const hooks = this.collectLoopHooks();
    let visibleTools: Record<string, Tool> = {};
    let policyTools: Record<string, Tool> = {};
    let visibleSystemPrompt = systemPrompt;
    let llmCallOpen = false;
    let disposed = false;
    let afterRunCalled = false;

    const finishRun = async (result: string) => {
      if (afterRunCalled) return;
      afterRunCalled = true;
      for (const hook of this.pluginManager.getHooks('afterRun')) {
        await hook({ context: policyContext, result });
      }
    };
    const closeLLMCall = async (finishReason: string) => {
      if (!llmCallOpen) return;
      llmCallOpen = false;
      for (const hook of hooks.afterLLMCall ?? []) {
        await hook({
          context: policyContext,
          finishReason,
          text: '',
          model: options.model ?? this.options.model,
        });
      }
    };
    const refreshVisibleTools = async () => {
      let nextTools = tools;
      let nextPrompt = systemPrompt;
      for (const hook of hooks.beforeLLMCall ?? []) {
        const result = await hook({
          context: policyContext,
          systemPrompt: nextPrompt,
          tools: nextTools,
          runContext: options.runContext,
          model: options.model ?? this.options.model,
        });
        if (result && 'systemPrompt' in result && result.systemPrompt !== undefined) {
          nextPrompt = result.systemPrompt;
        }
        if (result && 'tools' in result && result.tools !== undefined) {
          nextTools = result.tools;
        }
      }
      policyTools = nextTools;
      const presentation = await prepareToolPresentation({
        context: policyContext, tools: policyTools, systemPrompt: nextPrompt,
        runContext: options.runContext, model: options.model ?? this.options.model,
      }, hooks.prepareToolPresentation);
      visibleTools = presentation.tools;
      visibleSystemPrompt = presentation.systemPrompt;
      llmCallOpen = true;
    };

    try {
      for (const hook of this.pluginManager.getHooks('beforeRun')) {
        const result = await hook({
          context: policyContext,
          systemPrompt,
          tools,
          runContext: options.runContext,
          model: options.model ?? this.options.model,
        });
        if (result && 'systemPrompt' in result && result.systemPrompt !== undefined) {
          systemPrompt = result.systemPrompt;
        }
        if (result && 'tools' in result && result.tools !== undefined) {
          tools = result.tools;
        }
      }
      await refreshVisibleTools();
    } catch (error) {
      try {
        await finishRun('');
      } catch {
        // Preserve the initialization error as the actionable failure.
      }
      throw error;
    }

    return {
      getRegisteredTools: () => ({ ...tools }),
      getTools: () => ({ ...visibleTools }),
      getSystemPrompt: () => visibleSystemPrompt,
      executeTool: async (name, input, toolContext) => {
        if (disposed) throw new Error('Engine tool session is disposed');
        const tool = visibleTools[name];
        if (!tool || typeof tool.execute !== 'function') {
          throw new Error(`Unknown or unavailable tool: ${name}`);
        }
        await closeLLMCall('tool-calls');
        let output: unknown;
        try {
          output = await this.executeResolvedTool(tool, name, input, {
            context: policyContext,
            toolContext: { ...toolContext, runContext: toolContext?.runContext ?? options.runContext },
            getTools: () => disposed ? {} : policyTools,
          });
        } catch (error) {
          await refreshVisibleTools();
          throw error;
        }

        const toolCallId = toolContext?.toolCallId ?? `external:${name}`;
        policyContext.messages.push({
          role: 'tool',
          content: [{
            type: 'tool-result',
            toolCallId,
            toolName: name,
            output: { type: 'json', value: output },
          }],
        } as any);
        await refreshVisibleTools();
        return output;
      },
      executeRegisteredTool: async (name, input, toolContext) => {
        if (disposed) throw new Error('Engine tool session is disposed');
        const tool = tools[name];
        if (!tool || typeof tool.execute !== 'function') {
          throw new Error(`Unknown or unavailable registered tool: ${name}`);
        }
        await closeLLMCall('tool-calls');
        let output: unknown;
        try {
          output = await this.executeResolvedTool(tool, name, input, {
            context: policyContext,
            toolContext: { ...toolContext, runContext: toolContext?.runContext ?? options.runContext },
            getTools: () => disposed ? {} : policyTools,
          });
        } catch (error) {
          await refreshVisibleTools();
          throw error;
        }
        await refreshVisibleTools();
        return output;
      },
      dispose: async (result = '') => {
        if (disposed) return;
        disposed = true;
        try {
          await closeLLMCall('stop');
        } finally {
          await finishRun(result);
        }
      },
    };
  }

  private async executeResolvedTool(
    tool: Tool,
    name: string,
    input: unknown,
    options: { context: Context; toolContext?: ToolExecutionContext; getTools(): Record<string, Tool> },
  ): Promise<unknown> {
    const hooks = this.collectLoopHooks();
    const execution = {
      context: options.context,
      beforeHooks: hooks.beforeToolCall ?? [],
      afterHooks: hooks.afterToolCall ?? [],
      errorHooks: hooks.onToolError ?? [],
      toolContext: options.toolContext,
    };
    return executeToolWithHooks(tool, name, input, {
      ...execution,
      createNestedTools: toolContext => createNestedToolExecutor({
        ...execution,
        getTools: options.getTools,
        toolContext,
      }),
    });
  }

  /**
   * 获取服务
   */
  getService<T>(name: string): T | undefined {
    return this.pluginManager.getService<T>(name);
  }

  /**
   * 获取 plan mode 服务
   */
  private getPlanModeService(): PlanModeService | undefined {
    return this.getService<PlanModeService>('planMode') ?? this.getService<PlanModeService>('planModeService');
  }

  /**
   * 获取当前模式。`scope` selects one conversation's mode (the value a run
   * passes as `runContext.planModeScope`); omit it for the engine default.
   */
  getMode(scope?: string): PlanMode | undefined {
    return this.getPlanModeService()?.getMode(scope);
  }

  /**
   * 设置当前模式。Hosts that share one Engine across conversations must pass
   * `scope`, or the change applies to every conversation without a scope.
   */
  setMode(mode: PlanMode, reason: string = 'manual', scope?: string): boolean {
    const planModeService = this.getPlanModeService();
    if (!planModeService) {
      return false;
    }

    planModeService.setMode(mode, reason, scope);
    return true;
  }

  /**
   * 获取配置
   */
  getConfig<T>(key: string): T | undefined {
    return this.pluginManager.getConfig<T>(key);
  }

  /**
   * 设置配置
   */
  setConfig<T>(key: string, value: T): void {
    this.pluginManager.setConfig(key, value);
  }
}

// 重新导出类型
export * from './shared/types.js';
export * from './plugin/EnginePlugin.js';
export * from './plugin/UserConfigPlugin.js';
export { loop } from './core/loop.js';
export type { LoopOptions, LoopHooks, CompactionEvent } from './core/loop.js';
export { streamTextAI } from './ai/index.js';
export { maybeCompactContext } from './context/index.js';
export * from './tools/index.js';
