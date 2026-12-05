# AGENTS.md - packages/canvas-agent-tools

Local router for `@pulse-coder/canvas-agent-tools`. Read root `AGENTS.md` and `harness/README.md` first.

## Role and ownership

This pnpm workspace owns the shared host-neutral Canvas Agent tool registry, `HostCapability` contracts, host ports (`BroadcastPort`, `AgentCapabilityPort`, `AskUserPort`), shared `canvas_*` tool helpers, desktop-capability tool wrappers, and `requires` / `provides` parity tests consumed by both `apps/canvas-workspace` (Electron Main) and `apps/vps-daemon` (Web/H5 & VPS).

Normative architecture spec: `harness/spec/unified-agent-host/README.md`.

## Hard boundaries

- Zero Electron imports. Never import `electron`, `apps/canvas-workspace`, or `apps/vps-daemon` here.
- Every tool registered in `src/registry/catalog.ts` declares `requires: readonly HostCapability[]`. Host availability is derived strictly from `requires` + `provides`; never add manual divergence allowlists to parity tests.
- Keep `clarify` as the canonical user-question tool name; preserve `user_ask` only as a one-release alias.
- Never bypass the `@pulse-coder/storage` empty-canvas guard (`allowEmpty: true` is valid only when intentionally deleting the last remaining node).
- Keep new production TS files at or below 500 lines.

## Validation

Use `harness/validate/validation.yaml`:

```bash
pnpm --filter @pulse-coder/canvas-agent-tools typecheck
pnpm --filter @pulse-coder/canvas-agent-tools test
pnpm --filter @pulse-coder/canvas-agent-tools build
```
