# Unified Mac & Web/H5 Agent Host (Cross-Workspace Normative Spec)

Status: Active target architecture for converging `apps/canvas-workspace` (Mac Electron) and `apps/vps-daemon` (Web/H5 & VPS) around thin host shells and a shared product/Agent core.

## Principle

Base product capabilities stay isomorphic; host-only capabilities stay explicitly heterogeneous:

- **Frontend seam (`CanvasWorkspaceApi`)**: Shared React modules consume `CanvasWorkspaceApi`. Electron injects Preload IPC; Web/H5 injects HTTP/WS/SSE (`createWebWorkspaceApi.ts`). Web must progressively replace its non-Electron `createNoopNamespace` stubs with real daemon calls.
- **Backend seam (`packages/canvas-agent-tools` + Host Ports)**: Electron Main and `apps/vps-daemon` never import each other's source. Both depend on shared core packages (`packages/engine`, `packages/storage`, and the planned `packages/canvas-agent-tools`) and inject four ports (`StoragePort`, `BroadcastPort`, `CapabilityPort`, `AskUserPort`).
- **Host-specific capabilities (~22 Electron/plugin tools)**: Registered in the unified tool catalog with explicit `requires: HostCapability[]`. On Web/H5, `vps-daemon` routes them through `CapabilityRelay` when a same-workspace Mac client is online, and returns `capability_unavailable` when offline.

## Locked Product Decisions

1. **`clarify` vs `user_ask`**: Keep `clarify` as the canonical tool name (matching engine prompts, IPC events, and `vps-daemon`). Keep a one-release alias for `user_ask` during migration so existing `.pulse-coder/skills` and in-flight sessions keep working.
2. **Unattended `scheduled` permissions**: Allow `write`, `edit`, and `bash` inside the bound workspace directory. Do not keep a fake guardrail that disables `write`/`edit` while leaving `bash` enabled.
3. **No Web iframe relay provider**: Web/H5 browser iframes are blocked by CORS from inspecting arbitrary third-party pages. `CapabilityRelay` focuses on `Web/H5 -> vps-daemon Agent -> CapabilityRelay -> online Mac Electron`.

## Phased Rollout

- **Phase A (guards & OTA test gate — landed)**: Removed unconditional `allowEmpty: true` canvas writes in `agent-canvas-tools.ts`; mounted `builtInToolSearchPlugin` unconditionally via `enginePlugins` and deferred `web_search`/`web_fetch`; added `vps-daemon` typecheck/test gates to `.github/workflows/canvas-web-deploy.yml` before OTA publish.
- **Phase B + G' (shared tool package + parity gate — landed)**: Added `packages/canvas-agent-tools` (`@pulse-coder/canvas-agent-tools` with `AGENTS.md` and `validation.yaml`), shared `writeCanvasGuarded`, inverted `broadcast.ts` onto `BroadcastPort`, aligned `capability-port.ts` with the shared `AgentCapabilityPort` SSOT, and added `requires`/`provides`-derived `parity.test.ts` with zero manual allowlist.
- **Phase C (remove duplicate builtins — landed)**: Replaced `apps/vps-daemon/src/tools-rpc.ts` duplicated `run*` functions with `pulse-coder-engine` `BuiltinToolsMap` plus a thin `baseDir` wrapper, added optional `onChunk` to `ToolExecutionContext`/`BashTool` and `abortSignal` + GNU `grep` fallback to `GrepTool`, preserving `/v1/tools/exec` wire and SSE compatibility.
- **Phase F (runtime capability relay — landed)**: Wired `vps-daemon` `CapabilityRelay` into `agent-loop.ts` as `AgentCapabilityPort`, mounted deferred desktop capability tools (`createDesktopCapabilityTools`) with `capability_unavailable` offline degradation, and expanded Desktop `ALLOWED_REMOTE_RELAY_CAPABILITIES` with negotiated `extraAllowedCapabilities` while keeping `host.renderer.eval` and `plugins.install` permanently blocked.
- **Phase D + E (state parity, permissions, and Web UI wiring — landed core, follow-ups tracked)**: Routed `/v1/scheduled/*` and CORS `PATCH` in `server.ts`; added memory tombstones (`mergeVpsMemoryFiles`), `/v1/agent/prompt-profile` and `/v1/agent/memory` REST routes, 5-source skills discovery (`dataDir/skills` + `~/.pulse-coder`, `~/.agents`, `~/.coder`, `~/.claude`, `~/.codex`), `createToolOffloadPlugin`, 1-release `user_ask` alias, aligned Desktop `SCHEDULED_BUILTIN_TOOL_NAMES` (`write`/`edit`/`bash`), and wired `scheduled`, `promptProfile`, and `canvasSkills` in `webDaemonAdminApi.ts`. Remaining follow-ups: migrating `memory`/`scheduled-tasks` files into `@pulse-coder/storage` SQLite tables and remaining desktop-only renderer panels.
