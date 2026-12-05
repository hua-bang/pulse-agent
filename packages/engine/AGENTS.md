# AGENTS.md - packages/engine

Host-agnostic runtime (`Engine`/`PulseAgent`, streaming loop, compaction, plugins, hooks, services, built-in tools).

## Domain Constraints

- Prefer plugin, hook, tool, or service extension points over hardcoding host behavior into the core loop.
- Preserve tool merge order: built-in tools < plugin tools < `EngineOptions.tools` (highest priority).
- Built-in plugins load automatically unless `disableBuiltInPlugins: true`. `remote-server` and `canvas-workspace` disable defaults and hand-assemble ordered lists, so new default plugins do not propagate to them automatically.
- Public surface spans TWO barrels: `src/index.ts` and `src/built-in/index.ts` (`./built-in` is wider; `remote-server` and `canvas-workspace` import `./built-in` directly).
- Preserve `.pulse-coder/*` paths and legacy `.coder/*` compatibility unless explicitly migrating.
- Mechanical guards (non-blocking shell-safe tools, no raw `process.stdout/stderr.write`, orchestrator import boundary) are enforced by `scripts/harness/policy-governance.test.mjs` and `src/tools/file-tools.test.ts`.
- Before changing history cleanup, read `harness/knowledge/loop-lifecycle.md`; new cleanup must ship a regression test preserving later user turns.

## Domain References

- Contracts & architecture: `harness/knowledge/contracts.md`, `harness/knowledge/architecture.md`
- Loop & compaction: `harness/knowledge/loop-lifecycle.md`
- Plugins & tools: `harness/knowledge/plugin-system.md`, `harness/knowledge/tools-reference.md`
- Host integration & config: `harness/knowledge/host-integration.md`, `harness/knowledge/config-reference.md`
- Security & defects: `harness/knowledge/security-posture.md`, `harness/knowledge/known-defects.md`
- Procedures: `harness/skills/add-builtin-plugin.md`, `harness/skills/add-builtin-tool.md`
- Snapshot tool: `node harness/tools/describe-engine.mjs` (reads `dist`, build first)
