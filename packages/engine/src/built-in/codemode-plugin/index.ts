import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { cachedAsSchema } from '../../core/schema-cache.js';
import type { EnginePlugin } from '../../plugin/EnginePlugin.js';
import type { Tool } from '../../shared/types.js';
import { runCodemode, type CodemodeRuntimeOptions } from './runtime.js';

export type { CodemodeCall, CodemodeResult, CodemodeRuntimeOptions } from './runtime.js';

export interface CodemodePluginOptions extends CodemodeRuntimeOptions {
  /** Additional host-reviewed ordinary tools. MCP tools are eligible by default. */
  allowedTools?: readonly string[];
}

/** Opt-in plugin: never installed by the default built-in list. */
export function createCodemodePlugin(options: CodemodePluginOptions = {}): EnginePlugin {
  const allowed = new Set((options.allowedTools ?? []).filter(name => name !== 'codemode'));
  return {
    name: 'pulse-coder-engine/codemode',
    version: '0.1.0',
    async initialize(context) {
      const tool: Tool<{ code: string }> = {
        name: 'codemode',
        description: [
          'Run an async JavaScript function body with top-level await and return.',
          'Tool functions exist only on tools: use await tools["tool_name"](args), never a bare tool_name(args).',
          'Example: const ctx = await tools["canvas_read_context"]({detail: "full"}); text(ctx);',
          'Discover authorized names and callExpression with ALL_TOOLS; inspect schemas with describeTools(names).',
          'Copy the callExpression exactly, including brackets for names containing punctuation. Do not invent tool names.',
          'Calls execute serially. Output only needed results with text(value) or return.',
          'No filesystem or network globals; no automatic retries.',
        ].join(' '),
        inputSchema: z.object({ code: z.string() }).strict(),
        async execute({ code }, executionContext) {
          const executor = executionContext?.nestedTools;
          if (!executor) throw new Error('Codemode requires an active Engine tool execution context');
          const tools = executor.getTools();
          const catalog = Object.entries(tools)
            .filter(([name, item]) => name !== 'codemode' && item.codemode !== false
              && (item.codemode === true || allowed.has(name)))
            .map(([name, item]) => ({
              name,
              description: item.description,
              inputSchema: cachedAsSchema(item.inputSchema).jsonSchema,
              outputSchema: item.outputSchema ? cachedAsSchema(item.outputSchema).jsonSchema : undefined,
            }));
          const parentToolCallId = executionContext.toolCallId ?? `codemode:${randomUUID()}`;
          return runCodemode({
            ...options,
            code,
            catalog,
            parentToolCallId,
            signal: executionContext.abortSignal,
            executeTool: (name, input, signal, toolCallId, onIntercepted) => executor.executeTool(name, input, {
              abortSignal: signal, toolCallId,
            }, onIntercepted),
            onCall: call => context.events.emit('codemodeTool', call),
          });
        },
      };
      context.registerTool(tool.name, tool);
    },
  };
}
