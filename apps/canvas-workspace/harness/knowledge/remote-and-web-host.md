# Remote VPS, Local LAN Share, and Web/H5 Host Guards

Facts and executable failure guards for `src/main/remote/` (including `local-host/`), `src/renderer/src/platform/web-host/`, and their interaction with `apps/vps-daemon/`.

## Named Failures and Executable Guards

| Failure class | Required guard | Enforcing check |
|---|---|---|
| Packaged `node-pty` `posix_spawnp failed` (`app.asar.unpacked.unpacked`) | List `app.asar/node_modules` before `app.asar.unpacked/node_modules` in `buildDaemonNodePath()` (`local-host/index.ts`), ensure `spawn-helper` is executable (`0755`), and strip `ELECTRON_RUN_AS_NODE` from spawned shell env in `apps/vps-daemon/src/pty-hub.ts`. | `src/main/remote/local-host/local-host.test.ts`; `apps/vps-daemon/src/pty-hub.test.ts` |
| Packaged `better-sqlite3` missing or ABI mismatch | Resolve the Electron-ABI native binding and pass `PULSE_SQLITE_NATIVE_BINDING` to the spawned local daemon; serve `~/.pulse-coder/canvas` directly via SQLite WAL without duplicating data directories. | `src/main/remote/local-host/local-host.test.ts` |
| Cached `RemoteStorage` failing permanently after SSH tunnel restart / sleep | Wrap remote storage with `wrapReconnectableStorage()` (`src/main/remote/workspace-files.ts`) across all six `PulseStorage` repositories (`canvas`, `workspaces`, `conversations`, `conversationScopes`, `fileWrites`, `changes`). | `src/main/remote/remote.test.ts` |
| Web/H5 showing raw `ws-*` IDs or `~` cwd on fresh browsers | Treat `vps-daemon` `__workspaces__` manifest metadata (`name`, `icon`, `folderId`, `rootFolder`, `folders`) as the shared remote source, auto-register `rootFolder` into `WorkspaceDirRegistry` on admin manifest commit, and verify `/v1/agent/status?workspaceId=...` returns the bound `cwd`. See `harness/spec/workspace-metadata-ssot/README.md`. | `apps/canvas-workspace/harness/tools/verify-h5-real.mjs` |
| WebKit Frame stacking context blocking taps on child nodes | Keep `isolation: isolate` on `.canvas-node--frame:not(.canvas-node--frame-title-overlay)` so child z-index stays scoped inside the Frame. | `verify-h5-real.mjs` (Frame child `elementFromPoint` check + WebKit CI) |
| Mobile handles or shell leaking onto PC Web (`> 768px`) | Place default `display: none` rules for `.pulse-h5-shell` and `.pulse-h5-canvas-chat-handle` outside `@media (max-width: 768px)`. | `verify-h5-real.mjs` (`1280x800` PC Web regression suite) |
| Unstyled bottom sheets or broken desktop-override CSS selectors | Never add new `innerHTML` templates, `!important` overrides in `mobile.css`, or external `querySelector` patches against desktop chrome; use lazy Web-only React modules (also 0 KB desktop impact) or explicit layout props. | `src/main/__tests__/web-host-governance.test.ts`; `verify-h5-real.mjs` |
| iOS soft keyboard clipping composer or shifting floating topbar | Anchor `.pulse-h5-float-topbar` to `--h5-vv-offset-top` and keep `.chat-input-footer-right` flex children shrinkable (`min-width: 0`). | `verify-h5-real.mjs` (`visualViewport` keyboard simulation + composer clipping check) |

## Verification Boundary

- Automated gate: `node apps/canvas-workspace/harness/tools/verify-h5-real.mjs --ensure-build` runs a real ephemeral `vps-daemon` serving `dist/web`, seeds schema-valid data via `/v1/storage/rpc`, and tests mobile (`390x844`) and PC Web (`1280x800`). CI runs `--browser both` (Chromium + WebKit).
- Manual physical-device boundary: iOS Safari virtual keyboard transitions, address bar resize, and physical multi-touch inertia still require a quick Local LAN Share check when changing touch gestures or keyboard anchoring.
