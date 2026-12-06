# Engine Contracts

## Scope

`pulse-coder-engine` is the reusable runtime package. Hosts such as CLI, remote server, canvas workspace, ACP, and agent teams should integrate through engine options, plugins, hooks, tools, services, and run context.

Engine code should stay host-agnostic. Prefer an extension point before changing the core loop.

## Public Surface

- Package exports: `.`, `./src`, `./types`, and `./built-in`.
- Main exports: `Engine`, `PulseAgent`, `loop`, AI helpers, compaction helpers, provider builders, shared runtime types, built-in tools, and built-in plugins.
- Public types include `EngineOptions`, `EngineToolSession`, `LoopOptions`, `LoopHooks`, `CompactionEvent`, `EnginePlugin`, `EnginePluginContext`, `Tool`, `ToolExecutionContext`, `Context`, and `ClarificationRequest`.
- Built-in plugin exports under `pulse-coder-engine/built-in` are consumed directly by canvas and other hosts. The two barrels are asymmetric: `src/index.ts` re-exports 8 plugin instances but NOT `builtInToolSearchPlugin` or `SubAgentPlugin`, which only `src/built-in/index.ts` exports. Consumers reach those two through `./built-in`; a public-surface change should not blindly pattern-match the existing top-level list.

## Runtime Contracts

- `Engine.initialize()` creates the plugin manager, loads built-in plugins unless disabled, registers plugin tools, then merges `EngineOptions.tools` as the highest-priority override layer.
- Tool merge order is: host-selected built-in tools, plugin tools, then custom
  tools from `EngineOptions.tools`, then per-run `LoopOptions.tools` merged in
  `Engine.run` (`options?.tools ? { ...this.tools, ...options.tools } : { ...this.tools }`)
  as the highest-priority layer. `EngineOptions.builtInTools` replaces the
  default `BuiltinToolsMap` when supplied; omit it for the full default set or
  pass an empty object to opt out of engine built-ins.
- `LoopOptions` carries per-run surface: `tools` (see merge order above),
  `systemPrompt`, `promptCacheKey`, and stream callbacks `onReasoning`,
  `onToolInputStart`/`onToolInputDelta`/`onToolInputEnd`, and
  `onCompactionStart`. `promptCacheKey` rides only the OpenAI-compatible
  provider path (`prompt_cache_key` cache-node routing affinity in
  `src/ai/index.ts`); the Claude path deliberately drops it. bash streams
  stdout/stderr chunks through `ToolExecutionContext.onChunk` (`src/tools/bash.ts`).
- Built-in plugin order is defined by `src/built-in/index.ts`; changing it can change runtime behavior.
- `src/core/loop.ts` owns streaming events, tool-call/result events, LLM hooks, tool hooks, run hooks, retry/backoff, abort handling, timeout handling, and context compaction.
- Hook behavior should remain composable across hosts. Do not assume a single CLI, server, or canvas caller.
- `beforeToolCall` runs against the final per-run tool table (including tools
  registered or injected by plugins), receives that invocation's
  `ToolExecutionContext`, and may replace the context or short-circuit with an
  `output`. Host safety policies should use this boundary when a denied call
  must become a normal tool result without executing the underlying tool.
- Tools should keep explicit schemas where possible and preserve `ToolExecutionContext` propagation, including `runContext`, clarification callbacks, abort signal, and `toolCallId`.
- `Engine.createToolSession()` is the policy-safe boundary for an external
  model harness. `getRegisteredTools()` exposes the post-`beforeRun` registry
  (including deferred definitions), while `getTools()` exposes only the
  current model presentation table after `beforeLLMCall` policy and
  `prepareToolPresentation` filters. The session also exposes the
  policy-adjusted prompt; execution still performs schema validation and the
  normal before/after tool hooks. Callers must always `dispose()` it so
  `afterLLMCall` / `afterRun` lifecycle hooks close.
- `Engine.dispose()` runs each plugin's `destroy(context)` once, in reverse
  initialization order, logging and skipping failures. Hosts call it when an
  engine is retired; `TeamLead.dispose()` forwards it.
- `EngineOptions.config`, `Engine.getConfig/setConfig` and plugin
  `ctx.getConfig/setConfig` are one store.
- `EngineOptions.userConfigPlugins` and the `UserConfigPlugin*` types are
  deprecated no-ops kept for source compatibility; nothing scans config files.
- Plan mode accepts an optional `scope` on `getMode/setMode` (service and
  Engine helpers). Runs select one with `runContext.planModeScope`; unscoped
  runs and calls use the engine-wide default.
- `ToolExecutionContext.llm` carries the executing run's provider, model,
  modelType and context window to tools. `PulseEngineInstance.runChild(context,
  options)` (reached via `ctx.getEngineInstance()`) runs a nested loop with
  the engine's model resolution and loop hooks; `SubAgentPlugin` uses both and
  removes `*_agent` tools from the child table. `SubAgentPlugin` accepts
  `{ agentDirs }`.
- Preserve `.pulse-coder/*` as the preferred runtime config root and `.coder/*` compatibility unless there is an explicit migration plan.

## Extension Boundary

### Nested tools

`ToolExecutionContext.nestedTools` is the current run's policy-safe tool
capability. `getTools()` exposes the current policy table after `beforeLLMCall`,
before presentation-only deferral, with caller rules applied; `executeTool()` validates inputs and runs tool hooks
without appending model history or opening/closing model lifecycle steps.
Nested authority comes from the outer invocation; child calls can only supply
their cancellation signal and correlation ID. An optional interception callback
distinguishes hook-generated results from actual underlying execution.
`parentToolCallId` and `resultTarget` are host metadata; script calls use the
`script` target so model-only offload does not replace their intermediate data.
Policy and presentation refresh at real model steps, preserving deferred-tool behavior.
The opt-in Codemode factory and result/event contracts are described in
[plugin-system.md](plugin-system.md#opt-in-codemode).

Use these before editing the loop:

`prepareToolPresentation` runs after all `beforeLLMCall` policy hooks. It can
filter model declarations and change descriptions/prompts, but cannot restore
removed tools or replace policy execution, schemas or caller metadata. ToolSearch
uses this hook: deferral affects model display, not script eligibility. Tools
removed by policy remain unavailable to scripts. `Tool.codemode: true` opts into
default script eligibility; `false` prohibits nested execution even with an
explicit Codemode host allowlist; unset requires that allowlist. Enabled tools
registered by the MCP plugin default to true, except MCP App tools (those with a
`ui://` resource), which register as false; names alone confer no eligibility.


- Plugin tools for new capabilities.
- Hooks for lifecycle behavior.
- Services for shared runtime state.
- Built-in plugins for repo-wide engine features.
- Host wrappers for CLI, server, canvas, or ACP orchestration.

## Known Consumers

| Consumer | Imports | Typechecks against |
|---|---|---|
| `packages/cli` | `PulseAgent`, `Context`, `TaskListService` (via `getService`), `ClarificationRequest`, `generateTextAI` | src (root paths alias); no typecheck script |
| `packages/agent-teams` | `Engine` (own instance per teammate), `Context`, `ILogger`, `LoopOptions`, `generateTextAI`; derives `EngineOptions` from the constructor signature | **dist** — clears `paths` to `{}`; the only dist canary |
| `packages/acp` | `ClarificationRequest` (type-only) | src |
| `packages/plugin-kit` | `EnginePlugin`, `EnginePluginContext`, `SystemPromptOption`, `Tool`, `ToolExecutionContext`, `OnCompactedEvent`; its `packages/plugin-kit/src/memory` module adds `OnCompactedInput`, its `packages/plugin-kit/src/langfuse` module adds `Context` | src |
| `apps/remote-server` | `Engine`, `Context`, `ClarificationRequest`, `Tool`, `ToolExecutionContext`, `buildProvider`, `CompactionEvent`, `LLMProviderFactory`; `./built-in`: all built-in plugins + `SubAgentPlugin`, hand-assembled with `disableBuiltInPlugins: true` | package exports (dist); no typecheck script |
| `apps/canvas-workspace` | `Engine`, `EngineToolSession`, `GenerateImageTool`, `buildProvider`, `LLMProviderFactory`, `ModelType`; `./built-in`: `createSkillsPlugin`, `createMcpPlugin`, `mcpAuth`, OAuth types (hand-assembled, skills+MCP only) | hand-written shim `apps/canvas-workspace/src/main/agent/engine.d.ts` for the base module (loose `any` types); `./built-in` relies on real dist types |

Consumer hazards:

- Six consumers typecheck against engine **source** via the root paths alias; only `agent-teams` checks against dist. "Typecheck green, dist broken" is therefore possible — treat `pulse-coder-agent-teams typecheck` as the dist canary after public-surface changes.
- The canvas shim's premise ("no .d.ts in dist") predates the current tsup setup: engine `build` emits DTS when `SKIP_DTS` is unset. Regenerating or removing the shim is an open product decision; until then canvas typecheck is blind to the base engine surface.

Contract changes should consider local validation in `../validate/` and any root impact overlay in `../../../../harness/validate/validation.yaml`.
