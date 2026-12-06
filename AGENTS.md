# AGENTS.md

Global judgment rules; `CLAUDE.md` imports this file. Mechanical boundaries (pnpm/Node 22, `workspace:*`, Biome lint, `apps/devtools-web`, non-blocking tools, logging, import/size limits) are enforced by CI and `scripts/harness/policy-governance.test.mjs`.

- Establish the problem, goal, and current evidence before editing; reuse existing modules rather than adding speculative abstractions.
- Prefer plugin, hook, tool, or service boundaries over hardcoding host behavior into `packages/engine`.
- Never satisfy file/component line limits by compressing formatting or stripping comments; split by cohesive responsibility.
- Never commit keys or tokens; keep secrets env-only. Internal remote routes stay loopback-only and require `INTERNAL_API_SECRET`.
- Use `.pulse-coder/` for new runtime config; preserve `.coder/` compatibility unless explicitly migrating.
- Run tests, typecheck, and `pnpm run lint` for changed packages before finishing.

## On-Demand Reference (read only when relevant to the task)

- Active cross-workspace specs: `harness/spec/` (`unified-agent-host`, `unified-storage`, `workspace-metadata-ssot`, `codemode`)
- Non-inferable security boundaries, deliberate unfixed defects, and platform/concurrency traps: `<workspace>/harness/knowledge/` (check `security-posture.md` / `known-defects.md` before changing auth, webhooks, storage concurrency, or terminal/packaged-tooling behavior)
- Remote-server ops runbook: `apps/remote-server/docs/runbook.md`
