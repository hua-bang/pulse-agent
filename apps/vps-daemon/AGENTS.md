# AGENTS.md - apps/vps-daemon

Local router for `@pulse-coder/vps-daemon`. Read root `AGENTS.md` and `harness/README.md` first.

## Role and ownership

This pnpm workspace owns the Node host daemon for remote VPS deployments and Desktop Local LAN Share. It serves `@pulse-coder/storage` RPC (SQLite WAL + `WorkspaceFiles` + SSE change stream), persistent `node-pty` and JSONL runtime execution, static Web/H5 bundles (`dist/web`), web mounts and shares, the headless `pulse-coder-engine` Agent loop, 24/7 scheduled tasks, and the pull-based `CapabilityRelay` to connected Desktop clients.

Cross-workspace unification target: `harness/spec/unified-agent-host/README.md` and `harness/spec/workspace-metadata-ssot/README.md`.

## Hard boundaries

- Bind to `127.0.0.1` by default; never expose unauthenticated `/v1/*` routes.
- Authenticate every `/v1/*` request with constant-time Bearer token comparison (`PULSE_VPS_TOKEN`).
- Confine `/v1/files` and `/v1/fs/*` access strictly within the configured `dataDir` / workspace bounds (reject path traversal).
- Reuse `@pulse-coder/storage` contracts directly; do not invent parallel database schemas or bypass the empty-canvas guard (`allowEmpty: true` is valid only when intentionally deleting the last remaining node).
- Register engine plugins through `EngineOptions.enginePlugins` (never top-level `plugins`) and mount `builtInToolSearchPlugin` unconditionally so `defer_loading` always takes effect.
- Keep PTY sessions independent of client disconnect (detach on SSE close; kill only on explicit kill).

## Validation

Use `harness/validate/validation.yaml`:

```bash
pnpm --filter @pulse-coder/vps-daemon typecheck
pnpm --filter @pulse-coder/vps-daemon test
pnpm --filter @pulse-coder/vps-daemon build
```
