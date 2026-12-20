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
| Client refresh/unmount sending `SIGHUP` to a shared daemon PTY (`zsh: warning: 1 jobs SIGHUPed`) | Treat lease-scoped `pty:kill(id, leaseId)` as local `detach()` for remote PTYs in `src/main/terminal/pty-manager.ts` and `webPtyClient.ts`; only explicit `kill(id)` without `leaseId` (Stop/Restart) terminates the daemon PTY. | `src/main/remote/multi-client-pty.test.ts`; `src/renderer/src/platform/web-host/createWebWorkspaceApi.test.ts` |
| Peer refresh skipping live PTY probe (`isRemoteVps === false` on first render) and overwriting shared `sessionId` / triggering `--resume` | Always pass `checkLive = true` to `resolveAutoResumeSession` (`useAgentNodeController.ts`) and probe `isLivePtySession` before falling back to `resume` (`useAgentSessionActivation.ts`). | `src/renderer/src/modules/coding-agent/session/useAgentSessionActivation.test.tsx` |
| Host/peer not syncing when another device runs in `local-host` or launches/resumes a new `sessionId` | Route `pty-bridge.ts` through `getRunningLocalHostTarget()` when whole-machine `local-host` is active, and track `mountedSessionIdRef` to auto-rebind (`attachOnly: true`) on live peer `sessionId` updates. | `src/main/remote/multi-client-pty.test.ts`; `src/renderer/src/modules/coding-agent/session/useAgentSessionActivation.test.tsx` |
| Web client over plain HTTP LAN/VPS IP (`Not Secure`) silently failing to send chat messages or launch Coding Agent nodes (`TypeError: crypto.randomUUID is not a function`) | Never call `crypto.randomUUID()` directly in renderer code; always use `randomUuid()` from `src/renderer/src/utils/randomUuid.ts` (which falls back to `crypto.getRandomValues` in non-secure contexts). | `src/renderer/src/utils/randomUuid.test.ts`; `src/renderer/src/modules/chat/runtime/useConversationRuntimeStream.test.tsx`; `src/main/__tests__/web-host-governance.test.ts` |

## H5 Button and Control Alignment (Desktop Parity)

H5 controls under `src/renderer/src/platform/web-host/mobile/h5ButtonSystem.css` follow Direction C (Soft Pill & Tactile) on top of Desktop `styles.css` tokens:

- **Decouple visual size from 44px touch targets**: never inflate visible button backgrounds to 44px blocks. Paint 30–34px visual controls using transparent border halos (`border: 6px solid transparent; background-clip: padding-box;`) or pseudo-element hit extensions (`::after`) so DOM hit boxes stay >= 44px without bloated chrome.
- **Tactile pill hierarchy**:
  - Primary CTAs: `var(--accent)` fill + `var(--ink-contrast)` text, pill radius on topbars/composer and `var(--radius-node)` in bottom sheets.
  - Secondary actions: `var(--surface)` fill + `var(--border-subtle)` hairline border + `var(--ink)` text.
  - Danger actions: `var(--tint-danger)` fill + `var(--tint-danger-border)` border + `var(--error)` text.
  - Floating glass chrome: `var(--chrome-glass)` + `var(--chrome-border)` + `var(--shadow-sm)`; icon-only bottom tabbar keeps screen-reader labels hidden visually while preserving 44px tab hit boxes.
  - Message-bottom shortcuts: collapse cleanly beneath bubbles and expand into a single floating pill with 15px borderless icon actions.
- **Keep cross-surface parity**: Chat tab and Canvas half-drawer share one composer button layout; zero CSS literal colors, radii, or shadows.

## Verification Boundary

- **Local Linux verification (real daemon + real browser UI)**: Linux devboxes with `/usr/bin/google-chrome` (or Playwright Chromium) can run full real-daemon UI and multi-client verification locally without macOS:
  - H5 & PC Web gate: `node apps/canvas-workspace/harness/tools/verify-h5-real.mjs --ensure-build` runs a real ephemeral `vps-daemon` serving `dist/web`, seeds schema-valid data via `/v1/storage/rpc`, and tests mobile (`390x844`) and PC Web (`1280x800`). CI runs `--browser both` (Chromium + WebKit).
  - Multi-client collaboration gate (Canvas + Chat + PTY): `node apps/canvas-workspace/harness/tools/verify-collab-real.mjs --ensure-build` (supports `--suite all|canvas|chat|pty`) launches one ephemeral `vps-daemon` serving `dist/web` with PC Web (`1280x800` ×2) and Mobile H5 (`390x844`) Chromium contexts to verify live Canvas node sync, live Chat-room `contentBlocks` streaming sync, bidirectional PTY sync, reload detach without `SIGHUP`/`Resume previous session`, scrollback replay, and peer `sessionId` auto-rebind. Pair with `pnpm --dir apps/canvas-workspace exec vitest run src/main/remote/multi-client-pty.test.ts` for Desktop `connectRemotePty` + Web `createWebPtyClient` coverage.
- **Manual physical-device boundary**: macOS Electron native window/menu packaging, iOS Safari virtual keyboard transitions, address bar resize, and physical multi-touch inertia still require a quick device check when changing those native boundaries.
