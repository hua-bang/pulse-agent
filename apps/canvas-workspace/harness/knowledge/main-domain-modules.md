# Main Process Domain Modules

Status: domain move complete (2026-06); `agent/tools.ts` split complete. This
doc is the CURRENT domain map plus the still-open follow-up splits. The
original file-by-file migration plan/mapping was completed and removed — see
git history of this file if you need it.

## Principles

- Prefer domain folders over technical buckets.
- Keep IPC handlers inside the domain they expose.
- Keep Electron app lifecycle code separate from product capability code.
- Move files first, then split large files after imports and tests are stable.
- Preserve IPC channel names and preload API shape during structural moves.
- Avoid broad `services/`, `utils/`, or top-level `ipc/` folders unless a file
  is genuinely shared across domains.

## Current Structure

Verified against the tree on 2026-10-07; if this drifts, `ls src/main/` wins.

```text
src/main/
  index.ts            # thin entrypoint -> app/bootstrap.ts
  __tests__/          # allowlisted cross-domain/process/governance suites only

  app/                # bootstrap, window(-manager), protocol, link-policy, logging,
                      # menu, identity, startup-metrics, update-ipc, shell-ipc
  canvas/             # store, sync/ merge policy, storage facade,
                      # persistence/ (paths, atomic JSON, schema, pollution),
                      # broadcast, workspaces, welcome-workspace,
                      # workspace-export-*, nodes/ (ipc, store, tags)
  agent/              # canvas-agent, service, ipc, run/ (chat protocol, prepared chat,
                      # segment execution, stop, run/chat registries, headless run),
                      # debug-trace, codex-sessions, prompt-profile(-ipc),
                      # workspace-doc-generator, workspace-meta, plugin-node-capabilities,
                      # capability/window ports (app-owned injection),
                      # mcp/, skills/ (incl. default and visual-style skills),
                      # tools/ (20+ split tool modules; the sibling tools.ts is a
                      # 2-line re-export shim kept for imports),
                      # backends/, conversation-runtime/, external/, observability/,
                      # mcp-apps/ (MCP App host), sessions/ (session store, index,
                      # mutation coordinator, send, SQLite backend, archive, run context),
                      # context/ (context-builder + per-turn context sections),
                      # memory/ (memory store + report), scheduled/ (scheduled port,
                      # prompt generator, session names), roles/ (role library + turn),
                      # scope/ (config scope + activation gate)
  agent-teams/        # service, store, ipc, pty-bridge, canvas-nodes,
                      # canvas-agent-session-adapter (pulse-coder-agent-teams integration)
  artifacts/          # store + ipc (pin-to-canvas logic lives inside ipc.ts)
  webview/            # registry, reader, cdp-session, dom-snapshot-script, ensure-operable
  terminal/           # pty-manager
  files/              # manager, watcher, skill-installer
  generation/         # html-generator + ipc
  models/             # provider/model config, resolution, secret storage + IPC
  runtime/            # control-server, capability-http, capabilities/
  remote/             # VPS workspace config, SSH tunnel, remote storage/files/PTY/exec-jsonl clients
  plugin-market/      # package readers, config + IPC, install/remove service
  settings/           # experimental-ipc,
                      # built-in-tools-config/-ipc, plugin-manifest-icons
  perf/               # loop-delay (startup/runtime perf counters feed perf/ gates)
  scheduled/          # scheduled task service, runtime + IPC
  default-browser/    # default-browser registration + deep links
  dock/               # right-dock tab mirror, tab actions, browsing history
  references/         # per-workspace pinned Library references + IPC
  telemetry/          # anonymous usage events: batching client, opt-out setting + IPC
```

`src/main/index.ts` stays a narrow entrypoint. It imports a small bootstrap
function and does not own product behavior directly.

## Domain Boundaries

### `app/`

Electron shell ownership: startup/shutdown orchestration, `BrowserWindow`
creation and window manager, custom protocol registration, link/popup policy,
main-process logging and fatal error hooks, menu, app identity, startup
metrics, update IPC. This folder should not know about canvas storage
internals or agent sessions beyond calling domain setup/teardown functions.

### `canvas/`

Workspace canvas ownership: workspace list/load/save IPC, domain repositories,
legacy v1/v2 storage migration, canvas update broadcasting,
workspace export (archive + external files), welcome workspace, knowledge
node records and tags (`nodes/`).

`@pulse-coder/storage` owns host-neutral repositories and the SQLite adapter;
Canvas owns the legacy importer and activation timing. Bootstrap waits for
Canvas and conversation cutovers before seeding or starting any writers.
Each data root uses `__storage__.sqlite`; its local activation ledger records
completed cutovers after backup, source revalidation, and integrity checks.
`__storage__.json` mirrors that state. Losing the marker restores it from the
database without re-importing old data; unknown authority fails closed. SQL
schema v1 upgrades require the surviving marker to establish authority, while
explicit unfinished imports in schema v2/v3 remain resumable. Legacy JSON is
retained but stops receiving writes after activation. Unknown schemas, broken
records, and missing active databases stop startup with a visible error rather
than returning an empty workspace. Markdown and attachments remain files.
Retained JSON is a pre-cutover recovery source, not a live downgrade target:
an older binary cannot see later SQLite edits through those files.

For an interrupted v1 split, a missing or syntactically broken `canvas.json`
can use `canvas.json.v1.bak` only when the v1 schema, complete node bodies,
node ids and source timestamp match the valid `.migrating` witness. Import
reads the backup without restoring files or cleaning partial atoms. Future
schemas and structurally invalid primary layouts still fail closed. Guards:
`persistence/readonly-upgrade.test.ts`.

A v1 `canvas.json` (no `schemaVersion: 2`) beside `nodes/<id>.json` files whose
content differs does not stop the cutover. `persistence/legacy/legacy-node-arbitration.ts`
applies the v1→v2 migration's rule: the node file wins when the inline copy has
no content or its `updatedAt` is strictly newer; otherwise `canvas.json` wins.
Both files stay untouched, both copies of each differing field are recorded in
`__storage-backup__/canvas-conflicts-*.json`, and startup logs them and shows a
non-blocking notice. Guards: `persistence/legacy-conflicts.test.ts`, including
parity with `migrateToV2`. To preview the outcome on a data root before
upgrading, run the read-only `harness/tools/check-legacy-canvas-conflicts.mjs`
(`--json` adds both copies); the same test keeps its decisions aligned.

Canvas mutations atomically commit records, a revision, and a change event.
Both app and CLI compare the revision and database generation; matching numeric
revisions from an old backend do not authorize an overwrite. The app polls the
commit log instead of watching SQLite/WAL files. Renderer persistence owns a
durable baseline, serializes saves, and rebases independent edits. When both
sides change the same field, the local value wins, the save continues, and a
notice tells the user; only a database-generation mismatch stops the merge. A
conflict must never block later saves. Drafts held only by the renderer are not
a cross-restart recovery guarantee.

Undo history holds whole document states. An external change (Canvas Agent,
CLI) adds no undo step; `CanvasDocumentHistory.applyExternal` applies it to
every recorded state, so undo and redo cannot remove another writer's nodes or
restore nodes that the writer deleted. Guards: `document/__tests__/`
`CanvasDocument.test.ts`, `revisionMerge.test.ts`, `useCanvasDocument.test.tsx`.

Markdown and attachment content in main goes through `files/workspace-files.ts`,
the shared `WorkspaceFiles` repository from `@pulse-coder/storage`. Reads carry
a `sha256:` content version, saves compare and swap on it, and image saves are
create-only. The Markdown index watches directories through it. Real-path
consumers (`AGENTS.md`, terminal agents, save-dialog exports, import staging)
stay direct. Guard: `files/workspace-files.test.ts`; scope and decisions:
`harness/spec/unified-storage/README.md` (S3).

CLI file writes record an intent with base and target contents in the same
transaction as their node change. Recovery applies a target only while the file
still matches the base and the node still owns the intent; it retains conflicting
versions. Filesystem replacement uses optimistic hash checks and atomic rename,
not a cross-editor transaction. `canvas/sync/markdown-index.ts` refreshes clean
indexes from disk and preserves dirty drafts. Guards: `persistence/sqlite-integration.test.ts`,
`sqlite-ipc.test.ts`, `sync/markdown-index.test.ts`, and the shared storage tests.

Workspace deletion is recoverable. The shared workspace repository records a
schema-v3 trash entry and atomically hides the Canvas and its conversation scope;
it retains nodes, edges, message bodies, current-session pointers, file intents,
and the original manifest entry. Markdown, attachments and retained legacy files
stay at their existing paths. Normal reads exclude deleted workspaces, writes and
file-intent recovery reject them, and deletion/restoration advance revisions so
old drafts cannot overwrite restored state. Global and other workspace scopes
are unchanged. Deletion and restoration commit the manifest entry in the same
transaction as the trash record.

A workspace import commits the bundle and its manifest entry in one transaction
and keeps `.workspace-import.json` in its directory until that commit. At
startup, before IPC, `persistence/recovery/import-recovery.ts` finishes any
import a hard interrupt left behind: a SQL-committed workspace gets its manifest
entry if it lacks one (journals from released builds, which committed the two
separately; the current selection is unchanged), a trashed or already published
one only loses the journal, and one that never reached SQL is moved to
`__storage-backup__/interrupted-imports/` instead of being deleted. Untrusted
journals are left in place and logged; a failed recovery never blocks startup.

The workspace manifest (`__workspaces__.json`) follows Canvas authority.
`persistence/workspace-manifest.ts` is its only reader and writer in main for
an active store: the first read imports the file once (with `.bak` fallback,
without trashed ids) under the storage lock, and later reads and writes use
the database only; the file is not written again. Direct readers
(`agent/workspace/workspace-meta.ts`, the channel plugin) also read through
it. Bundle changes pass their transaction to `updateWorkspaceManifestDocument`,
so the entry change commits with the bundle. Legacy stores keep the file.
Guards: `persistence/workspace-manifest.test.ts`, `persistence/workspace-trash.test.ts`.

The App and CLI use this same repository boundary. Before App deletion, mounted
Canvas documents flush their pending drafts and await persistence; a failed save
blocks the operation and retains the draft. Manifest visibility follows
the database even if a crash left stale entries; an empty active-workspace list
must not seed a replacement over deleted data. The CLI exposes `workspace trash`
and `workspace restore <id>`; restoration keeps identities and existing file
bytes, including external edits made while hidden. There is no automatic expiry
or permanent-delete command. Legacy-only stores require the normal App upgrade
before deletion; no caller falls back to irreversible directory removal.
Workspace deletion/import coordination in the renderer and the main-process
archive dialogs/actions are loaded on demand for those explicit user actions.

### `agent/`

Canvas agent ownership: chat/session lifecycle, engine integration, prompt
profile, MCP config (`mcp/`), agent skills
(`skills/`), workspace context building, agent tools (`tools/` — split into
per-capability modules; `tools.ts` is a compatibility re-export shim), debug
trace support, sending prompts into agent terminal nodes, workspace
documentation generation. Link-page detail extraction (`linked-page-context.ts`)
loads only when reading a URL node; startup summaries do not load its live-page
lookup and HTTP fallback coordinator.

Agent layout is deterministic and lives in `tools/_shared/layout/`: a
column-aligned grid (`grid.ts`), the frame/canvas/region modes, and seven board
presets (`layout-presets.ts`: `board`, `flow`, `matrix`, `stack`, `hub`,
`spotlight`, `masonry`) behind `canvas_apply_layout` `mode: "preset"`. Presets
place whole frames on shared column and row tracks (`frame-cells.ts`), so frame
edges line up, and widen cards to fill stretched frames. Agent-created notes
size their height from their text (`content-size.ts`); its constants follow the
card editor's typography in the renderer's `FileNodeBody/index.css`, so update
both together. Guards: `layout-presets.test.ts`,
`content-size.test.ts`. Node search (`canvas/node-operations.ts` with
`canvas/nodes/search-ranking.ts`) matches words separately, CJK by character
pairs, and ranks by matched terms; the `pulse-canvas` CLI keeps its own
substring search (`packages/canvas-cli/src/core/nodes.ts`).

### `agent-teams/`

Multi-agent teams ownership: team service and store, team IPC, PTY bridge for
teammate terminals, canvas node integration, session adapter into the canvas
agent. Integrates `pulse-coder-agent-teams`. `service.ts` is down from 2,569
to 1,849 lines; the remaining transition/watchdog state machines are the next
split opportunities.

### `artifacts/`

Generated and pinned artifact ownership: artifact metadata/versions,
create/update/delete IPC, pinning artifacts to canvas nodes (inside
`ipc.ts`). May depend on canvas storage APIs; canvas must not depend on
artifact internals.

### `webview/`

Embedded page ownership: webview registration, CDP session helpers, DOM /
accessibility-tree / screenshot reads, operability checks. Intentionally
separate from agent tools: the agent consumes webview capabilities, webview
code must not know about agent sessions.

### `terminal/`

PTY ownership: node-pty process lifecycle, terminal session
read/write/kill APIs, terminal IPC handlers. Agent terminal nodes use this
module through exported session helpers.

### `files/`

Local file helper ownership: open/save dialogs, renderer-exposed read/write
helpers, file watching, skill installation file operations. `file:preview`
uses `file-preview.ts` for bounded (512 KiB), regular-file-only UTF-8 reads;
`file:read` returns full UTF-8 text and its SHA-256 version for ordinary notes,
without the preview size cap. `file:write` accepts an optional expected version;
FileNodeBody always sends the version it read. `file:listDir` accepts an optional
`includeHidden` flag for the shallow Dock browser. Guard:
`src/main/files/file-preview.test.ts`. Text previews include a SHA-256 byte
version. `file:save-preview` checks that version, stages a sibling temporary
file, checks again, then atomically replaces the real file. In-app saves are
serialized per resolved path; external writers do not share that queue, so
conflict detection is optimistic rather than a cross-process filesystem lock.
Failed saves preserve the original and clean temporary files. Guard:
`src/main/files/file-save.test.ts`.

### `generation/`

Standalone generation ownership: HTML generation and its streaming IPC. Uses
the shared Main `models/` domain for provider resolution.

### `models/`

Shared Main-process model ownership: provider/model configuration, API-key
storage, environment resolution, provider model discovery, and the
`canvas-model:*` IPC surface. Agent and Generation consume this domain.

### `runtime/`

Local runtime integration ownership: runtime control HTTP server, local MCP
server, MCP registration. Keeps optional local service endpoints out of the
Electron app shell.

### `plugin-market/`

Agent Plugin package ownership: package reading and validation, plugin
directory/config persistence, native-code policy, skill/MCP discovery,
install/remove mutations, and both legacy Canvas-plugin and market IPC.

### `settings/`

Settings and feature-flag ownership: the shared feature registry resolves
`experimental`, product-owned `stable`, and enabled-user-only `grandfathered`
lifecycles; only the applicable entries surface as Experimental overrides.
This module owns built-in tools config + IPC and plugin manifest icons. Canvas
plugin directory/config state and its IPC live with `plugin-market/`. If a
setting becomes domain-specific, it moves into that domain.

### `perf/`

Main-process performance counters (loop delay) feeding the `perf/` gate
system and `.github/workflows/perf.yml`.

### `scheduled/`

Scheduled task ownership: task service, runtime, and IPC. Scheduled may
use Agent to run a task. Agent reaches Scheduled only through
`agent/scheduled/scheduled-port.ts`.

### `default-browser/`

Default-browser ownership: OS registration and incoming deep links. It must
not import `app/`.

### `dock/` and `references/`

`dock/` mirrors right-dock tabs, pushes tab activation, and stores browsing
history (detail: `harness/knowledge/dock-browser.md`). `references/` stores
per-workspace pinned Library entries (contract: `src/shared/references.ts`).

## Open Follow-ups

Phases 1 (domain move) and 4 (agent tools split) of the original plan are
done. Still open:

- **Canvas storage split** — paths, atomic JSON/recovery, schema contracts,
  pollution detection, and interrupted-migration recovery now live under
  `canvas/persistence/` while
  `canvas/storage.ts` preserves the existing caller interface. Remaining
  follow-up: move full-canvas read/write and the v1→v2 state machine behind
  the same facade.
- **Canvas store split** — `canvas/store.ts` still owns IPC registration,
  in-memory workspace state, watcher lifecycle, migration progress
  broadcasting, and startup pollution audit together. Queue merge policy now
  plus snapshot/diff projection, the workspace-level canvas.json watcher, and
  the v2 per-node watcher live under `canvas/sync/`; workspace paths come from
  persistence SSOT.
  Keep public setup/teardown names stable for the remaining split.
- **Agent Teams service split** — `agent-teams/service.ts` still combines plan
  application, task transitions, human gates, PTY/session recovery, and the
  heartbeat loop behind one wide class. Plan normalization/dependency-DAG
  validation live in `agent-teams/planning.ts`, and PTY output protocol parsing
  lives in `agent-teams/canvas/output-markers.ts`. Phase/session startup projection is
  owned by `agent-teams/state/projection.ts`, while command execution and bounded
  output capture live in `agent-teams/verification.ts`. Session-exit matching
  and queued-launch grace decisions live in `agent-teams/state/recovery-policy.ts`;
  Team Lead briefing/execution protocol text lives in `agent-teams/prompts.ts`.
  Agent/task/gate name and fallback rules live in `agent-teams/resolution.ts`.
  Working-directory inference lives in `agent-teams/canvas/working-directory.ts`.
  PTY-hot-path node→agent lookup/cache lives in `agent-teams/canvas/agent-node-resolver.ts`.
  Debounced runtime-event→canvas broadcasts live in `agent-teams/state/team-event-broadcaster.ts`.
  Heartbeat workspace discovery and its disk-scan cache live in `agent-teams/canvas/workspace-discovery.ts`.
  Legacy persisted-state repair ordering and transitions live in `agent-teams/state/state-repairs.ts`.
  Preserve the IPC-facing use cases while moving the remaining state machines
  into owner-local modules.
- **Agent flat-file grouping** — `mcp-apps/` and `sessions/` are grouped.
  About 85 flat `.ts` files (tests included) remain in `agent/`; group further
  sub-domains by moving files only, and keep IPC channel names stable.
- **Main domain dependency ratchet** — the process-layer import check now also
  prevents `agent -> app`, `agent -> runtime`, `agent -> scheduled`,
  `artifacts -> agent`, `canvas -> agent`, `default-browser -> app`,
  `generation -> agent`, `plugin-market -> agent`, `runtime -> app`,
  `settings -> plugin-market`, and `webview -> agent`. Tighten remaining
  reverse edges as each one is replaced by an injected capability or an
  owner-facing interface.

## Import Rules

- Domains may depend on lower-level capability modules through public exports.
- `app/` may call `setup*` and `teardown*` functions but should not import
  domain internals.
- `agent/` may read canvas, artifact, webview, and terminal capabilities.
- `canvas/` should not import `agent/`.
- `webview/` should not import `agent/`.
- `artifacts/` may import canvas storage APIs to pin artifacts, but canvas
  should not import artifact internals.
- Prefer `index.ts` barrel files only where they hide internal substructure and
  do not create circular dependencies. `agent/window-port.ts` is the one
  app-owned window capability seam: bootstrap injects `window-manager` there
  so Agent tools and `runtime/capabilities` never import the `app/`
  composition layer. It names its two lookups explicitly:
  `getFocusedCanvasWindow` (focused window first) and `getLiveCanvasWindow`
  (the registered window only, never focused or created). The
  sibling `scheduled-port.ts` similarly keeps Agent tools/session labels from
  importing Scheduled's runtime, while Scheduled may still use Agent to run a task.

Process directions and the protected Main-domain edges listed above are
enforced by `src/main/__tests__/import-boundaries.test.ts` (run via
`pnpm --filter canvas-workspace test` — there is no CI for it; see
`harness/knowledge/conventions/architecture-boundaries.md`). The same suite
also rejects every cycle in the complete `src/main/**` top-level domain graph;
plugin adapters under `src/plugins/main/**` remain a separate extension surface.

## Compatibility Rules

The following must not change during structural refactors:

- Electron preload API exposed through `window.canvasWorkspace`
- IPC channel names
- on-disk canvas data paths and JSON shapes
- model configuration path and format
- workspace session paths
- runtime control file path and local HTTP API
- plugin registration behavior and canvas-agent tool names

Behavioral changes should be separate follow-up commits after a structural
move has passed typecheck and tests.

## Document transactions and artifact pinning

- External canvas-store synchronization must treat edges as first-class state.
  SQLite rejects stale saves and uses baseline-based renderer merges for nodes,
  edges, and metadata; `updatedAt` is not a substitute for a revision. The legacy
  fallback retains its timestamp merge. Guards: the document
  `CanvasDocumentPersistence.test.ts` / `revisionMerge.test.ts`, plus legacy
  `src/main/canvas/__tests__/store-merge.test.ts` / document `externalMerge.test.ts`.

- Cross-mindmap topic transfers are canvas-level atomic transactions: rekey
  every moved topic subtree, update both maps in one history snapshot, and
  degrade bound edges in that same snapshot when a whole source map is removed.
  Topic components own only drag intent; `useCanvasDocument` owns mutation and undo.
  A failed workspace read sets `loadFailed` and does not raise the save-failed
  toast. Reload runs load again and does not flush a save.
  Guards: `useCanvasDocument.test.tsx` and `Canvas/CanvasLoadState.test.tsx`.

`src/main/artifacts/ipc.ts` — pin refuses sentinel (`__*`) scopes, dedupes against a live mirror, list/get lazily clear a stale `pinnedNodeId`, delete removes the canvas mirror node; `artifact:list-all` (metadata-only summaries) skips `__*` dirs EXCEPT `__global_chat__` (session-store sentinel rule — a blanket skip silently hides global artifacts). Library drawer = renamed ReferenceDrawer: Pinned entries persist per workspace via the `references` IPC domain (`src/main/references/`, `src/shared/references.ts`, hydrate/save in `Workbench/useReferenceEntries.ts`); Artifacts source tab is `ReferenceDrawer/ArtifactsPicker.tsx` (cross-scope pin disabled by design). Tests: `src/main/artifacts/__tests__/pin-lifecycle.test.ts`

## Main and shared entry reference

- `src/main/index.ts`: thin Electron main entrypoint.
- `src/main/app/bootstrap.ts`: startup wiring for IPC, canvas storage, agent,
  teams, plugins, runtime-control, window creation, and teardown.
- `src/preload/index.ts`: exposes `window.canvasWorkspace` and assembles bridge
  APIs.
- `src/shared/canvas.ts`: canonical canvas node, edge, reference, and workspace
  node contracts.
- `src/main/dock/`: right-dock tab support in main — `tab-store.ts` (tab
  mirror), `tab-actions.ts` (tab-activation pushes), `history-store.ts`
  (browsing history). Detail: `harness/knowledge/dock-browser.md`.
- `src/main/webview/lifecycle/lifecycle.ts`: shared Canvas-node and right-dock webview
  lifecycle policy. Real-time Feishu/Lark hosts remain eligible for the 1fps
  paint throttle but are exempt from L2 freeze and therefore L3 discard; match
  the guest's current URL, not the node/tab's originally saved URL.
- `src/main/canvas/store.ts`: workspace manifest/store IPC, watchers, export,
  import, and migration hooks.
- `src/main/canvas/storage.ts`: atomic JSON I/O, v2 split storage, migration,
  recovery, and pollution detection.
- `src/main/agent/`: Canvas Agent service, session store, prompt config, tools,
  and chat IPC; shared provider/model config lives in `src/main/models/`.
- `src/main/agent-teams/`: agent-team service, store, IPC, PTY bridge, and
  canvas node integration.
- `src/main/runtime/control-server.ts`: loopback runtime server used by live
  `pulse-canvas` commands.
- `src/plugins/main/`, `src/plugins/renderer/`, `src/plugins/types.ts`: Canvas
  plugin registries and shared plugin contracts.
- `src/main/remote/client.ts`, `src/main/local-host/index.ts`, `src/main/remote/share-ipc.ts`:
  when a workspace targets this machine's own Local LAN Share daemon (matching
  `hostId` or loopback) and the daemon is stopped, reads and writes fall back to
  local SQLite (`~/.pulse-coder/canvas`) instead of failing with `ECONNREFUSED`.
  Local LAN Share uses loopback for same-machine traffic and refreshes stale
  Wi-Fi LAN IPs. Guard: `src/main/local-host/local-host.test.ts`.
- `harness/`: workspace harness container — `knowledge/` (conventions + maps),
  `tools/driver/` (Electron launch, CDP, screenshot, input, logs, cleanup),
  `tools/verify-h5-real.mjs` (real Vite web build + Playwright 390x844 mobile
  verifier), `skills/` (agent procedures), `validate/` (check bindings).
