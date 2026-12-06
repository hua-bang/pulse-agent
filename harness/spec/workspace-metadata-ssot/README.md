# Workspace Metadata SSOT (Cross-Workspace Normative Spec)

Status: Active target design for converging workspace metadata across Desktop (`apps/canvas-workspace`), `apps/vps-daemon`, and Web/H5 (`platform/web-host`).

## Problem

Workspace attributes currently live across five partial stores:

1. Desktop `__workspaces__.json` + local SQLite
2. VPS `__workspaces__` canvas metadata (`name`, `icon`, `folderId`, `rootFolder`, `folders`)
3. VPS `workspace-dirs.json` (`WorkspaceDirRegistry`)
4. VPS `web-mounts.json` and `shares.json`
5. Browser `localStorage` (`pulse_web_workspaces`, `pulse_web_active_ws`)

Every new cross-device field (`name`, `rootFolder`/`cwd`, `folders`, mounts) currently requires bespoke side-channel sync patches across clients.

## Normative Ownership Rules

1. **Single authoritative server record per host**: On a `vps-daemon` host, workspace metadata (`id`, `name`, `icon`, `folderId`, `rootFolder`, `updatedAt`) and folder hierarchy (`folders[]`) have one authoritative store on the daemon.
2. **Derived indices stay strictly derived**: `WorkspaceDirRegistry` (`workspace-dirs.json`) and `/v1/agent/status` `cwd` are derived from the authoritative workspace metadata on write — never mutated via unrelated side channels that drift from the manifest.
3. **Browser `localStorage` is a read-through cache, never an authority**: Web/H5 renders daemon-returned metadata first and only uses `localStorage` for credentials, active-workspace preference, and offline fallback. Fresh browsers must never display raw `ws-*` IDs when the daemon holds a display name.
4. **No new per-field sync pipelines**: Adding a workspace attribute must extend the shared workspace metadata contract in one place (`src/shared/` + daemon manifest schema), not add another dedicated sync module or RPC interceptor.

## Acceptance Criteria

- Creating or renaming a workspace, changing its folder, or binding its `rootFolder` updates the authoritative manifest once; Desktop, PC Web, H5, `/v1/agent/status`, Terminal, and Folder Explorer observe the same values without an extra chat turn or manual reload workaround.
- Verified end-to-end by `apps/canvas-workspace/harness/tools/verify-h5-real.mjs` against a real `vps-daemon` instance.
