# AGENTS.md

Global judgment rules and workspace routes; `CLAUDE.md` imports this file. Mechanical boundaries (pnpm/Node 22, `workspace:*`, Biome lint, `apps/devtools-web`, non-blocking tools, logging, import/size limits) are enforced by CI and `scripts/harness/policy-governance.test.mjs`.

## Judgment Principles

- Establish the problem, goal, and current evidence before editing; reuse existing modules rather than adding speculative abstractions (add a layer only for a real second caller or test boundary).
- Prefer plugin, hook, tool, or service boundaries over hardcoding host behavior into `packages/engine`.
- Never satisfy file/component line limits by compressing formatting or stripping comments; split by cohesive responsibility.
- Never commit keys or tokens; keep secrets env-only (or vault helpers for plugins). Internal remote routes stay loopback-only and require `INTERNAL_API_SECRET`.
- Use `.pulse-coder/` for new runtime config; preserve `.coder/` compatibility unless explicitly migrating.
- Creating/updating a PR is not completion: after pushing, run `node scripts/harness/check-pr-ready.mjs <pr-number>` and resolve failing required checks or P0/P1 findings before reporting done.

## Acceptance

Run `node scripts/harness/run-harness-check.mjs --level standard` for completed changes (use `--path` to scope; include Canvas explicitly when affected, as root core scripts exclude it). Harness edits must pass `node scripts/harness/check-harness.mjs` with `harnessGaps: 0`.

## Workspace Routing

Read the affected workspace `AGENTS.md` before changing domain code:
- `packages/engine/AGENTS.md`
- `packages/cli/AGENTS.md`
- `packages/agent-teams/AGENTS.md`
- `packages/acp/AGENTS.md`
- `packages/plugin-kit/AGENTS.md`
- `packages/storage/AGENTS.md`
- `packages/canvas-agent-tools/AGENTS.md`
- `packages/canvas-cli/AGENTS.md`
- `apps/canvas-workspace/AGENTS.md`
- `apps/remote-server/AGENTS.md`
- `apps/vps-daemon/AGENTS.md`
- `apps/telemetry-gateway/AGENTS.md`
