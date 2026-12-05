# AGENTS.md - packages/agent-teams

Multi-session team coordination above `packages/engine` and below host apps (`apps/canvas-workspace`, `packages/cli`).

## Domain Constraints

- Two surfaces: classic in-process (`src/*.ts`, legacy file-backed) and protocol runtime (`src/runtime/`, forward path, store-backed). Host-specific UI/PTY belongs in host apps.
- Team completion requires deliverable evidence, not only an agent claim. Verify commands, handoffs, review state, dependency blocking, round checkpoints, and human gates are protocol-level concerns.
- `TASK_METADATA_KEYS` is shared with hosts; changes to `round`, `scope`, `verify`, `lastVerify`, or failed-dependency metadata affect consumers.
- Public runtime exports (`src/runtime.ts`, `src/runtime/index.ts`) are contracts; verify parity with `node harness/tools/describe-agent-teams.mjs`.

## Domain References

- Lifecycle & defects: `harness/knowledge/core-lifecycle.md`, `harness/knowledge/known-defects.md`
- Contracts: `docs/contracts.md`
- Procedures: `harness/skills/add-task-metadata-key/SKILL.md`, `harness/skills/add-task-status/SKILL.md`
- Validation: `harness/validate/validation.yaml`
