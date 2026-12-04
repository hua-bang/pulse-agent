# Chat sessions

Scope: the Canvas Agent chat surface's session lifecycle — renderer-side
loading states, the full-page chat route's relationship to the right dock's
content tabs, right-dock width behavior, and the main-process layer that keeps
runs session-anchored so different conversations in one workspace can stream
concurrently. Read this
before changing `modules/chat/sessions/useChatSessions.ts`
(`src/renderer/src/modules/chat/sessions/useChatSessions.ts`), the full-page
chat topbar / dock content-tabs toggle, `RightDock/state/dock-width.ts`
(`src/renderer/src/modules/dock/internal/RightDock/state/dock-width.ts`), or
`src/main/agent/service.ts` and its collaborators (`active-chat-registry.ts`,
`session-mutation-coordinator.ts`, `prepared-chat.ts`,
`canvas-run-registry.ts`, `run-session-context.ts`, `session-file-io.ts`,
`clarification-registry.ts`, `session-store.ts`,
`chat-failure-persistence.ts`, `src/renderer/src/modules/chat/attachments/useChatAttachments.ts`).

## Conversation-runtime architecture (2026-09)

Chat run state is now conversation-owned. The workspace owns one shared
CanvasAgent (single Engine + tools/MCP/config/plan-mode) as a stateless runTurn
seam; each conversation key (`ConversationKey = { storeId, sessionId }`) owns an
independent runtime:

- Main: `src/main/agent/conversation-runtime/conversation-runtime.ts`
  (`ConversationRuntime`: messages, queue, abort, clarification, persistence)
  + `conversation-runtime-registry.ts` (per-scope registries) +
  `conversation-service.ts` (service facade) + `conversation-ipc.ts`
  (IPC: `canvas-agent:conversation-chat` / `conversation-abort` /
  `conversation-stop-relay` / `conversation-clarify-answer`).
- Renderer: `src/renderer/src/modules/chat/runtime/conversationStore.ts` (useSyncExternalStore keyed by
  ConversationKey; snapshot cache keeps getSnapshot referentially stable),
  `src/renderer/src/modules/chat/runtime/useConversationRuntimeStream.ts`
  (keyed stream hook driving the store +
  conversation IPC), `useChatComposerController.ts` (composer root used by
  BOTH `ChatPanel` and `ChatPageBody`).

Two conversations in one workspace run fully in parallel; a second turn against
the SAME conversation is queued (not interleaved). Switching conversations is
just changing the store selector — no destroy/replay/lease. The legacy
compensation chains (`useChatStream`, `useChatComposerState`,
`useChatTurnLease`, `useChatScopeActivity` / `chatScopeActivityStore`,
`useChatRunReattach` / `chatRunReattach`, `chatRunWatchdog`,
`useConversationBranching`, `recoverChangedChatSession`, `chatThreadCache`,
`toolStreamState`, `visualStreamSubscription`) were DELETED. The legacy main
path (`ActiveChatRegistry` + `SessionMutationCoordinator` + prepared-chat
protocol) remains only for conversation-less callers (scheduled tasks) and
backward-compatible IPC; it is not the surface path anymore.

Key invariants and their guards:

- Changes to conversation IPC, preload, or main runtime require a full
  Electron restart; renderer HMR cannot validate those contracts and may leave
  an old main process exhibiting already-fixed switching behavior.
- `conversation-chat` acknowledges transport acceptance immediately. The
  model turn continues asynchronously and settles through the keyed
  `chat-complete` event; awaiting model completion in the invoke handler keeps
  successfully submitted text stuck in the composer for the whole turn.
- Rail `Running` badges query `ConversationRuntimeRegistry`, not the legacy
  `ActiveChatRegistry`; keyed runs never register in the legacy prepared-chat
  path. The selected conversation suppresses its own badge, while background
  conversation ids remain visible until their runtime returns to idle.
- The first user message is persisted before the model turn starts. While that
  turn is running, the renderer's keyed conversation store contributes a live
  session row to the rail immediately; the durable session list takes over once
  the turn settles. This keeps a newly-created chat visible and preserves its
  `Running` marker when the user switches away.
- Terminal background activity is renderer-global and keyed by completion id:
  visible conversations suppress notices; genuine background success uses a
  short info toast, failure uses an error toast, and the rail keeps
  `Done`/`Failed`/`Stopped` until that conversation is opened. Duplicate
  delivery for one run must not reopen notification eligibility.

- A conversation key is `scopeSessionStoreId(scope) + sessionId`; the store
  mapping is `shared/conversation-runtime.ts` (`conversationKey`).
- Clarification answers must cross both registries: the conversation runtime
  accepts the surface reply, and `createConversationRunner` forwards that answer
  to `CanvasAgent.answerClarification` to release the engine's run-owned wait.
  `CanvasAgent.chat` treats its clarification callback as a notification; merely
  returning a promise from that callback does not resume the tool. Publish the
  external notification only after the conversation wait is registered/active.
  Guards: `conversation-runtime/conversation-runner.test.ts` and the channel
  `__tests__/bridge.test.ts` use the real registry's notification-only contract,
  including reply/stop and topic isolation (not an awaitable mock callback).
- Runtime queue/abort/clarification/persist are exercised in
  `conversation-runtime/conversation-runtime.test.ts` and
  `conversation-runtime/service-conversation-runtime.test.ts` (parallel runs,
  per-conversation isolation, same-conversation serialization, delta streaming).
- Renderer store + switch-only-selector + shared snapshot:
  `modules/chat/runtime/conversationStore.test.ts`, `modules/chat/runtime/useConversationRuntimeStream.test.tsx`,
  `modules/chat/runtime/useConversationRuntimeStream.shared-snapshot.test.tsx`,
  `ChatComposer/__tests__/useChatComposerController.test.tsx`.
- Tool-section collapse is derived: assistant messages with tool calls start
  collapsed, and the user's explicit toggles override that per conversation.
  Do not rebuild the collapsed set from `snapshot.messages`; each streamed text
  batch replaces that array and would undo the user's toggle. A multi-role turn
  persists and returns one attributed assistant message per speaker
  (`assistantMessages`); the renderer splices them in place of the live draft.
  Guards: `useConversationRuntimeStream.test.tsx` and
  `conversation-runtime/conversation-runner.test.ts`.
- Session hydration is always qualified by `{ scope, sessionId }`; fetched
  messages are written to that conversation store BEFORE React adopts its
  selector. An unqualified `onMessagesLoaded(messages)` callback can capture
  the previous key and recreate the false New Chat empty state.
- Persisted hydration is rejected while that conversation's renderer snapshot
  is running. Disk intentionally lags the live turn until completion; replacing
  the live list would drop the current user message and make later deltas merge
  into an older assistant. Stream text and completion target the turn-owned
  assistant index rather than whichever assistant happens to be last.
- Navigation keeps requested and committed conversation keys separate. Rail
  selection and the visible body commit together only after hydration; failed
  loads retain the previous committed conversation. A pending navigation
  effect is keyed by its intent, not by callback identity: renderer state
  updates during hydration must not restart the same `loadSession` request.
  Per-turn IPC listeners are released on every terminal path.
- Each renderer submission supplies a fresh trace run ID and submission timestamp.
  The conversation service starts host timing before scope activation, forwards it
  through the runtime/runner, and completes it only after final persistence.
  The session ID remains the stream routing key, never the timing correlation ID.
  Renderer text/terminal marks observe React commits; missing marks (for example,
  a turn completed off-screen) remain missing rather than becoming zero.
  Guards: conversation service timing tests, `useChatRenderTiming.test.tsx`, and
  the DevTools performance-model tests.
- The conversation input contract carries request context, attachments, and
  mentioned workspaces through renderer → IPC → runtime → engine. Persistence
  retains user context/attachments and assistant tools, run id, and role
  metadata. Tool-result persistence must retain the complete renderer-facing
  payload, including an MCP App descriptor; otherwise the settled snapshot
  replaces the live tool event and silently removes its inline UI. A persistence
  failure is a failed turn, never an empty success.
- Follow-up, cold-load, fork, delete/reload and cross-workspace model history
  use `sessionMessageToModelMessage` in `role-turn.ts`. It restores stored
  tool names, call IDs, inputs, statuses, results and errors as explicitly
  historical, untrusted evidence alongside assistant text. Provider-specific
  tool frames are not reissued. The projection keeps the latest 20 calls per
  assistant message with a 30k-character serialized evidence bound, marks
  omitted calls/excerpts, and leaves stored content and later user turns intact.
  UI activity being visible is not enough: `run-session-context.test.ts` and
  `__tests__/role-turn.test.ts` assert that the next model context receives the
  actual saved outcome, including a stopped `page_run`.
- Conversation-runtime reads and full-state writes use the same per-scope
  `SessionMutationCoordinator` tail as load/new/delete. Its run lease remains
  active through persistence, so pointer changes cannot redirect a completed
  turn and deletion cannot resurrect a running conversation. Run controls
  always address the selected conversation key.
- The local E2E model uses the Responses API (`POST /v1/responses`), matching
  `createOpenAI(...)`'s default model path. `harness/mock-llm.test.mjs` pins a
  non-empty streamed response; conversation failures must remain `ok:false`
  through runtime → service → IPC instead of rendering an empty success.

## VPS chat runtime (server-authoritative runs)

When a workspace binds a VPS with VPS storage and runtime, its chat turns run
on the VPS daemon, not on the desktop agent.

- Switch: `chatRuntime?: 'vps' | 'local'` in the remote workspace config
  (`src/main/remote/config.ts`). With no value, the desktop uses the daemon
  only when `/v1/agent/status` reports `configured`. `resolveVpsRunnerDeps`
  decides once per registry; the decision holds until the app restarts.
- The daemon owns the run. `AgentRunHub` (`apps/vps-daemon/src/agent-runs.ts`)
  keeps a seq'd event log per run, a per-session FIFO queue that the daemon
  dispatches itself, and 10-minute retention after a run finishes. A closed
  HTTP stream only unsubscribes; it never stops the run.
- The daemon owns persistence. It writes the user message when the run starts
  and the final, stopped, or failed reply when it ends. The desktop runtime uses
  `persistence: 'runner'` and does not persist or checkpoint the turn. The one
  exception: an edit/regenerate cut persists the history before the edited
  message, and the daemon appends the new user turn.
- Clients follow a run with `followVpsRun` (`src/shared/vps-agent/run-stream.ts`),
  shared by desktop main and the web host. The client chooses the runId, so a
  retried start re-attaches instead of starting twice. A dropped or silent
  stream (45 s idle watchdog) resumes with `?after=<last seq>`; a gap past the
  buffer gets one `snapshot` event. The reconnect budget is 120 s without events.
- Stop asks the daemon (`POST /v1/agent/abort` with `runId`) and keeps
  following, so the stopped reply arrives. The client detaches only when the
  daemon is unreachable.
- Attach falls back to the daemon's active run for runs another member started.
  The shared chat room requests an attach for a peer turn with a `runId` while
  this window is idle. Chat-room events and turns filter strictly by
  `conversationId`, so a new draft never shows another session's live turn.
- Each run executes in its workspace's VPS folder, not one daemon-wide folder.
  The desktop sends the workspace `cwd` with each start; the daemon
  (`apps/vps-daemon/src/agent-workdir.ts`) keeps it per workspace in
  `<dataDir>/workspace-dirs.json`, so web and shared members, who omit it, run
  in the same folder. Only admin tokens rebind a folder; share tokens stay
  inside `PULSE_VPS_WORKDIR`, which is also the fallback.
- While the VPS runtime is active, the desktop chat-room enqueue/stream path
  returns `fallback`; the daemon queue replaces the client lease queue.
- Known gaps: the daemon queue is memory-only; the VPS runner does not send
  attachments or MCP app context; the daemon agent has fewer tools than the
  desktop agent; clarification and relay are not supported over the VPS runner.
- Guards: `apps/vps-daemon/src/agent-runs.test.ts`, `agent-loop.test.ts`,
  `src/shared/vps-agent/run-stream.test.ts`,
  `conversation-runtime/vps-conversation-runner.test.ts`,
  `useSharedChatRoom.test.tsx`.

## Turn recovery

A turn can outlive the renderer stream that started it, and the app can stop
before a turn settles. These rules keep the visible thread and the saved thread
the same.

- **Reattach.** While a turn runs, the main runtime keeps the reply so far as
  the snapshot `draft`. `canvas-agent:conversation-attach` returns that snapshot
  and adds the calling window to the conversation's stream subscribers. It never
  activates a scope, so a cold or idle conversation returns `running: false`.
  The handler is synchronous: the events a window receives before the reply are
  already in the snapshot. Renderer `runtime/conversationTurnObserver.ts`
  installs a paused observer, applies the snapshot when the reply arrives, then
  resumes. Each keyed surface calls `attachConversationTurn` when a conversation
  opens; a conversation this renderer already observes is skipped.
- **Subscribers.** Stream events go to every subscribed window: the window that
  sent the turn and each window that attached. Destroyed windows are pruned on
  send. Guards: `conversation-ipc.test.ts`, `conversationTurnObserver.test.tsx`.
- **Draft checkpoints.** While a turn streams, the runtime saves the changed
  reply every `DRAFT_CHECKPOINT_MS` (5 s) as an assistant message with
  `turnStatus: 'failed'`, `failureKind: 'interrupted'` and `retryable: true`.
  The final write replaces it, and no checkpoint can land after the final write.
  After a crash, at most the last interval of output is lost. Guard:
  `conversation-runtime.recovery.test.ts`.
- **Interrupted turns.** A thread that ends with a user message while no turn
  runs shows `ChatInterruptedTurn` with Try again: the app stopped before the
  first checkpoint, or the turn never started. `startConversationTurn` adds the
  user message and sets running in one store publish, so a sent turn never
  renders as interrupted. After a renderer reload the marker can show briefly
  until attach answers.
- **History truncation.** Edit, regenerate and Try again cut the conversation at
  their turn. When later user turns exist, regenerate and Try again ask first
  (`ChatRecoveryConfirm`, which also offers Fork instead), and the edit form
  states how many later messages resending removes. The latest turn keeps
  one-click recovery. Guard: `ChatView.history-truncation.test.tsx`.
- **Failure display.** Only the failed message shows a failed reply (outcome,
  details, retry). The conversation banner is for errors without a message:
  start failures, rejected recovery, and a changed session. Guards:
  `useConversationRuntimeStream.test.tsx`, `conversation-runner.test.ts`.

## Durable session storage

Bootstrap activates conversations through `sessions/sqlite/migration.ts` before
constructing an Agent. `SessionStore` preserves its public API while using
`@pulse-coder/storage` repositories after activation. The default session root
shares the Canvas database; `PULSE_CANVAS_SESSION_STORE_DIR` keeps its own root.
Current-session pointers and their session mutations commit atomically. Message
append is incremental; edits/compaction replace messages with revision checks.
Creation is explicit: an append or save cannot recreate a deleted session.

The first upgrade imports current/archive JSON and display metadata, preserving
unknown message fields and attachments. Current takes precedence over archived
copies of the same id. Source snapshots and original files remain available;
restarts reconcile incomplete staging before activating. Once active, old JSON
is not re-imported. An unreadable file (invalid JSON or session shape, in
current, archive, or display metadata) is skipped: the rest migrates, the source
stays in place, the list is written to `__storage-backup__/conversations-skipped-*.json`
and logged, and startup shows a non-blocking warning. Because SQL is then
authoritative, a later repair of that file is not picked up automatically.
Unsupported future schemas, I/O errors, and files that vanish mid-read still stop
activation visibly. Conflicting archive copies with equal modification times also stop activation;
the importer cannot infer which history is authoritative without a current copy.
Cold rail/list/read paths query storage without starting tools or an Agent.
Rail search filters by title and date at once. After a 250 ms pause it also
asks `agent.searchSessions(query, limit, 'content')`, which scans stored
user/assistant message text in main (`searchSessionContent` in
`sessions/session-title-search.ts`); a late answer for an old query is dropped.
The default `'title'` mode is unchanged. Guard: `session-title-search.test.ts`,
`ChatSessionsRail/__tests__/ChatSessionsRail.test.tsx`.

Workspace export uses a consistent Canvas+conversation snapshot and an injected
archive codec; Canvas never imports the Agent implementation. Import generates
fresh revisions and rewrites managed attachment paths. Failed-import compensation
checks conversation revisions as well as Canvas state before removing its import.
Full workspace import/export checks the injected archive port before reading or
writing archive state. A separate `PULSE_CANVAS_SESSION_STORE_DIR` database is
rejected visibly because one workspace transaction cannot include it. Independent
session reads and writes still work; paths resolving to the same database are
accepted. Guards: `workspace-session-archive.test.ts`,
`sqlite/migration.test.ts`, `sqlite/store.test.ts`, and the shared
conversation/workspace repository suites.

With `PULSE_CANVAS_PERF`, successful SQL session mutations report logical JSON
bytes for metadata plus the appended or replaced messages. Unchanged and failed
writes do not emit the metric; this measures payload size, not physical WAL bytes.

During application quit, runtime disposal aborts active turns and resolves queued
waiters as stopped. `SessionMutationCoordinator.stopAndDrain` rejects new runs,
aborts leased runs, and awaits their final queued writes before Agent archival.
The Canvas Agent service (engine, tools, session stores) is not in the main
startup entry. `getCanvasAgentService()` imports and constructs it on the first
agent call and returns a promise; concurrent callers share one load. Callers that
only touch already-live agents (skill rescans, MCP status reads, the conversation
runtime's `getAgent`) use `peekCanvasAgentService()` and do not trigger a load.
Guard: `agent-service-lifecycle.test.ts`; `bundle.main_raw_kb` in
`perf/baselines.json`.

`teardownCanvasAgent` is awaitable. The service lifecycle retains every pending
window-close drain, including earlier
service instances from windows reopened on macOS, for the final quit to await.
Bootstrap allows five seconds for writer drain. If a provider ignores abort or
a write remains pending, it logs the timeout and
leaves database handles open until process exit. Only committed data is durable
in that case. Closing all windows on macOS does not close the storage handles.
Guards: `agent-service-lifecycle.test.ts`, `session-mutation-coordinator.test.ts`, conversation runtime tests, and
`src/main/app/storage-lifecycle.test.ts`.

## Loading-state flags

Three flags look similar and are not interchangeable.

- `sessionsLoading` — the session LIST is being fetched. Drives the rail
  spinner in `ChatSessionsRail.tsx` and the panel dropdown in
  `ChatHeader.tsx`.
- `sessionLoading` — THIS conversation's messages are being fetched. Drives
  `ChatThreadSkeleton.tsx` in place of the thread, rendered via `ChatView` →
  `ChatMessages`.
- A third, unrelated flag: the stream hook's `loading` (from
  `useConversationRuntimeStream` via the conversation store snapshot) means
  "the model is generating". That one drives the three-dot `.chat-loading`
  indicator, never the skeleton.

`sessionsLoading` and `sessionLoading` both live in `modules/chat/sessions/useChatSessions.ts`
(`src/renderer/src/modules/chat/sessions/useChatSessions.ts`). Do not
conflate them.

**`runThreadFetch` and the request token.** Every thread-replacing IPC call —
`getHistory`, `loadSession`, `loadCrossWorkspaceSession` — MUST go through
`runThreadFetch`. It owns the `sessionLoading` flag AND a monotonic request
token that drops superseded responses. Without it, two quick session picks
let the slower one overwrite the session the user actually chose.
`handleNewSession` must keep bumping that same token so an abandoned load
can't repaint a blank new chat over whatever the user has since switched
into.

**Cold history, UI thread switching, and empty-chat creation are independent of Agent startup.**
`canvas-agent:history` reads the visible thread and active session id from
`history-snapshot.ts` without starting the tool-capable Agent. The renderer's
`canvas-agent:load-session` path likewise moves the durable pointer through a
standalone `SessionStore`; if an Agent is already active, the coordinator uses
it instead so its in-memory context stays synchronized. `new-session` follows
the same rule: a cold scope creates and acknowledges its durable empty draft
through `SessionStore`, while an already-active Agent uses its live store.
None of these cold paths may await Engine, Skill, plugin, or MCP initialization:
installing remote plugins can make that startup take many seconds, while local
session pointer work does not require tools. A later send or other Agent-only
operation performs the normal single-flight scope activation and restores the
durable current pointer. This also avoids a background initializer racing a
newer UI pointer change.
Guards: `src/main/agent/__tests__/service-history.test.ts` and
`src/main/agent/__tests__/session-store.test.ts`.

A selected conversation, empty or resumed with history, schedules a silent
scope warmup after 750ms (a resumed conversation's scope is cold after an app
restart). Warmups are keyed by conversation, and scope activation is idempotent,
so an already-active scope costs nothing.
The first effective composer input, paste, attachment, quick action, or send
starts that warmup immediately and cancels the delay. Warmup is fire-and-forget
from renderer to main; failures stay out of the composer until a real send,
and `ScopeActivationGate` coalesces warmup with the send-time activation. This
keeps New Chat instant without moving the entire cold-start wait to first send.

Composer text paste goes through `insertPlainText`
(`src/renderer/src/modules/chat/mentions/insertPlainText.ts`). Do not paste
multi-line text with `execCommand('insertText')`: Chromium fires two `input`
events per line, and each one re-serializes the whole field and writes the
draft store. A 400-line SQL paste froze the window for about 2.2s. Guard:
`insertPlainText.test.ts`.

**Session listings are metadata-indexed.** Each store's existing
`agent-sessions/metadata.json` is upgraded lazily to a versioned document that
keeps title/pin metadata plus a per-file summary (session id, recency, message
count, preview, mtime, and size). The first read, a legacy flat metadata file,
or an inventory mismatch rebuilds the index from durable session files;
unchanged listings use only metadata plus file stats and never parse message or
tool-result bodies. Current/archive writes and removals update the index through
the same atomic metadata writer; index failures are cache failures and must not
change the success/failure semantics of the authoritative session write. The
cross-workspace rail aggregates these indexes in parallel.

**Seeding.** `sessionLoading` is seeded TRUE at mount. Effects run after
first paint, so a false seed would flash the empty state before the fetch
even starts. `skipInitialHistory: true` therefore OBLIGES the caller to call
`handleLoadSession` itself — with the initial history fetch skipped, nothing
else will ever clear that seeded-true flag.

**Submit veto.** Sending is vetoed while `sessionLoading` is true. A streaming
reply does not block New chat or switching chats in either the dock panel
(`ChatHeader` `switchDisabled`) or the chat page rail: the run keeps going in
its own conversation and shows a `Running` marker. The veto is
implemented in `useChatComposerInput`' `isSubmitBlocked`, not at a single call site,
because the composer has TWO submit paths: the send button and
`handleKeyDown`'s Enter key. A guard placed only in a caller's `handleSubmit`
is a hole — one of the two paths would bypass it.

Tests: `src/renderer/src/modules/chat/sessions/useChatSessions.test.tsx`,
`src/renderer/src/modules/chat/components/ChatComposer/__tests__/useChatComposerInput.submit-veto.test.tsx`,
and `src/renderer/src/modules/chat/components/__tests__/ChatSessionLoading.test.tsx`.

## Live Agent activity feedback

A running assistant message must never become visually empty merely because it
already has tool calls. The compact Activity row covers the whole pre-answer
sequence: preparing before the first tool, the latest running tool, and
the latest settled tool action while the model continues after tool results.
For `bash`, prefer its explicit `args.description` over the generic tool name;
live tool records carry renderer-observed `startedAt` / `finishedAt` timestamps
so the single Activity row can show `action · overall elapsed time`; when there
is no tool yet, the action falls back to `Working`. The adjacent disclosure
button toggles tool details directly. Live tool details start expanded for
each streaming message; the user can collapse them. While collapsed, the row shows the
current or latest real tool action. While expanded, the row falls back to
`Working · elapsed` because the detailed list already names every action; do
not repeat the current action in both summary and details. Do not add a separate
timer row, completed-count row, or generic post-tool row. Once answer text
starts, the text itself replaces Activity.

The live details disclosure remains mounted so both opening and closing animate
through a 160ms `0fr`/`1fr` grid-row transition plus a 120ms opacity transition.
The closed subtree is `visibility:hidden` and `aria-hidden`, removing its
controls from focus navigation; reduced-motion disables both transitions.
Guards: `__tests__/ChatToolCalls.test.tsx` and
`__tests__/ChatMessages.accessibility.test.tsx`.

While context compaction runs, Activity reads `Compacting context` with a
text shimmer (reduced motion shows plain text). Backends report the phases
through `run/compaction-status.ts` (one listener per session, since a
conversation runs one turn at a time); conversation-ipc forwards them on
`canvas-agent:compaction:{sessionId}`. The renderer keeps the state in
`runtime/conversationCompaction.ts` and clears it on the end phase, the next
text or tool event, or turn completion. A compaction after answer text brings
the status row back for its duration. Guards: `segment-execution.test.ts`,
`conversation-ipc.test.ts`, `conversationTurnObserver.test.tsx`,
`ChatMessages.pending.test.tsx`.

Activity exists only while the overall turn is still running, so its summary
icon is always a spinner, even when the latest visible tool has settled. Check
marks belong only to completed rows inside expanded tool details; showing one
in the collapsed summary falsely claims that the whole turn is complete.

Per-tool logs (raw args/results) stay collapsed unless the user opens them, failed operations do
not force raw JSON/details open, and streaming assistant messages hide their
relative transcript timestamp because that timestamp belongs to the whole
message rather than the current operation. In the full-page rail, background
running status occupies the title row's fixed status slot as a quiet spinner,
never a second `Running` line. Do not add an in-thread progress banner that
shifts the transcript.

Live reasoning tokens (`reasoning-delta`) stream from `packages/engine` through
Electron main and `apps/vps-daemon` (`run-stream.ts` / `webAgentClient.ts`) into
one chronological `thinking ↔ tool` process timeline (`chat-content-blocks.ts`,
`OrderedChatContent.tsx`, `ChatToolCalls/index.tsx`). Deep paths compact to
`…/<parent>/<file>` with semantic tool labels (`toolFormatting.ts`). A settled
assistant turn that ran tools without final prose—or produced no text—renders a
compact settled note (`ChatMessage/index.tsx`) rather than leaving a blank ghost
avatar.

Guards: `modules/chat/components/ChatMessages/__tests__/ChatMessages.accessibility.test.tsx`,
`modules/chat/components/ChatMessage/ChatToolCalls/__tests__/ChatToolCalls.test.tsx`, and
`modules/chat/components/ChatSessionsRail/__tests__/ChatSessionsRail.test.tsx`.

## Long-thread rendering

Every message in a thread is mounted (no virtualization yet), so an 800-turn
thread keeps about 12,000 elements in the DOM. `ChatMessage` is memoized, and
`ChatMessages` passes identity-stable forwarders from `useStableRowHandlers`
instead of inline or per-render callbacks. A row prop that changes identity on
every composer keystroke or stream delta re-renders the whole history
(measured: 72 ms per keystroke at 800 turns, versus 18 ms memoized). Opening such
a thread still takes several seconds; virtualization is the remaining fix.
Guard: `ChatMessages/__tests__/useStableRowHandlers.test.tsx`.

## Stopped-turn outcome lifecycle

A stopped turn keeps a compact recovery marker while it remains the latest
user-visible outcome. Once a later user message moves the conversation on,
that old marker is hidden; the partial assistant content stays in history.
Failed-turn outcomes remain visible because their diagnostics and retry state
are still relevant. Guard:
`modules/chat/components/ChatMessages/__tests__/ChatMessages.accessibility.test.tsx`.

## Stable full-page session rail

The full-page rail is a unified, cross-scope index. Its folder tree must stay
structurally stable while the selected conversation changes scope.

- With `allWorkspaces` present, `listAllSessions` is the single list source;
  do not also fetch `listSessions` and reconcile two snapshots of the same
  store.
- `sessionsStoreId` records which scope produced the committed `sessions`
  array. During a cross-scope thread load it can intentionally differ from
  `agentScope`; `useStableSessionRail` must group rows by this committed owner,
  never re-label them using the destination scope early.
- Folder collapse state is user state. Reconciliation may initialize a new
  folder or expand the active folder, but must preserve manually expanded
  siblings and manually collapsed active folders; it must not mutate state
  merely because search filtered or refreshed a folder. Large folders preview
  ten sessions with explicit progressive disclosure so one scope cannot push
  the rest of the rail out of view; the current session stays in that preview.
- While a conversation opens, keep the rail visible and mark only the pending
  row busy through `aria-busy`; do not dim the rail or swap in a transient
  spinner. The full-page body must not add an in-flow opening banner: even a
  one-frame banner shifts the entire thread. Disabling or replacing the whole
  rail destroys spatial context.
- New-chat and session transitions keep the previous thread as the stable exit
  surface while `sessionLoading`, but fade it over 120ms before the committed
  conversation replaces it. A genuinely empty destination enters with the
  matching 120ms opacity/4px transition. Keep the rail and composer stationary;
  reduced-motion disables both transitions. Guard:
  `__tests__/ChatSessionLoading.test.tsx`.
- Session and group recency use exact `updatedAt`; the calendar date is only a
  compatibility fallback. Main excludes active session stores from the global
  disk scan because their live agents supply the authoritative list.
- An empty current pointer is a composer draft, not history: `listSessions`,
  active-agent group reconciliation, and disk scans omit it. Starting New chat
  while that pointer is empty reuses it, so repeated clicks do not manufacture
  invisible rows.
- The full-page rail and top-right New chat controls immediately start an
  unassigned draft; they never ask for workspace metadata before the user can
  type. Only a real workspace row's `+` starts a workspace-owned draft. An
  unassigned draft has no placeholder workspace label in the topbar, while a
  workspace-owned draft shows that workspace's real name. Delivery feedback
  calls the unassigned destination AI Chat rather than exposing the internal
  `General` scope label. A cross-scope draft creates the target pointer
  before the body switches scope and focuses the composer after adoption;
  intent ordering prevents a slower earlier request from replacing a newer
  destination click.

Guards: `modules/chat/sessions/useChatSessions.test.tsx` composes cross-scope loading with the
unified rail and pins the one-source list contract;
`modules/chat/components/ChatSessionsRail/__tests__/ChatSessionsRail.test.tsx` pins expansion preservation, pending-row
feedback, the title-only row layout, precise recency ordering, and workspace
row draft actions;
`src/main/agent/__tests__/service-history.test.ts` pins active-store exclusion.

### Dock chat session switcher

The dock header's session menu shows the current scope's recent sessions and,
when cross-scope rows plus `onOpenSessionInScope` are available, lists
conversations owned by other workspaces directly below them. Selecting an
other-workspace row closes the menu and delegates to
`onOpenSessionInScope`, which switches to that conversation's owning scope and
lets the target scope load the selected session; it must not call
`handleLoadSession` with the source workspace id, because that path imports the
conversation into the current scope. Copy is intentionally not exposed in this
menu for now. Guard:
`__tests__/ChatHeader.cross-scope.test.tsx`.

## Full-page chat topbar vs dock content tabs

The full-page chat topbar (`chat/ChatPageBody/index.tsx`, shared by the AI Chat
page and a scheduled task's chat page) has NO close button. Its right-most
control instead shows/hides the dock's CONTENT tabs (link / artifact /
node-detail / canvas-preview) beside the chat, and must never navigate — a
control that routes away from the page the user is reading is not a panel
toggle. That toggle is a labeled "Tabs" button, not a bare icon, and the
session title stays visible whether or not the session list is open. Guard:
`ChatPageBody/__tests__/ChatPageNavigationChrome.test.tsx`.

Shared topbar controls must carry their own button styles: `ChatAnchors` uses
`ui/Button` (icon, md) rather than relying on the lazily loaded ChatPanel CSS.
Cold-loading `/chat` does not load that panel stylesheet; a raw trigger otherwise
falls back to browser-default chrome. Guard: `ChatAnchors/__tests__/ChatAnchors.test.tsx`;
visual verification must include a populated cold chat route, not only canvas-first navigation.

`RightDock/dock-content-tabs.ts` owns that switch, via
`store.toggleContentTabs`:

- `openChat` / `toggleChat` cannot serve these routes, because the tab they
  target (the chat/terminal tab) is hidden on this route.
- An expanded dock still pointing at the chat/terminal tab must be
  re-pointed at a content tab rather than collapsed — collapsing instead
  would make the first click read as a no-op.
- The button stays visible and actionable even when no content tab exists.
  Its first click opens the scoped workspace canvas in preview mode
  when possible; global/scheduled scopes and an already-mounted canvas create
  a blank browser tab instead. Its topbar position must not jump as tabs land.

**Entry rule.** The AI Chat page opens on its conversation alone: each
entry, and each Dock scope change while on the page, collapses the dock, and
the Tabs button shows the scope's tabs. A Workspace's Canvas and its AI Chat
share one Dock scope, so leaving the page restores what the scope showed
before (an open dock chat stays the dock chat, not the first content tab).
Owner: `RightDock/useChatPageDockEntry.ts`; guard: its adjacent test.

**Inset rule.** These routes reflow like any other route, through
`reserveSpace` — the dock inset must NOT be gated on `chatTabEnabled`. Gating
it on `chatTabEnabled` is what previously let a link tab overlay and cover
the AI Chat page.

**Exits.** ⌘/Ctrl+Shift+L toggles out of the AI Chat route. Bare Escape stays
with local controls (image previews, menus, message editing); it must never
navigate out of chat, whether the composer or the page owns focus. Both the
app shortcut registry and `useChatNavigation` must preserve this boundary;
regressions are covered by their respective shortcut/navigation tests.

Tests: `RightDock/__tests__/dock-content-tabs.test.ts`, plus the no-chat-tab
inset case inside `RightDock/index.test.tsx`.

### Canvas-tab editing host boundary

Canvas tabs always open in preview mode. Only the dedicated `/chat` AI Chat
route may show an explicit Edit action; canvas tabs in the workspace dock,
scheduled-task chat, Nodes, Skills, and plugin routes remain read-only. The
capability is derived from the current route and passed through App →
RightDock → DockPanes → CanvasPreview. It is never persisted on the tab, so a
retained tab drops back to preview synchronously when its host changes and a
later return to AI Chat does not revive the old edit session.

Edit mode mounts the canonical `Canvas` implementation rather than teaching
the snapshot preview to mutate. This preserves nodes+edges history, save
failure handling, updatedAt merging, flush-on-unmount, and undo/redo. The dock
viewport is local: it auto-fits the pane and never overwrites the workspace's
main-canvas transform; node-only saves retain the transform loaded from disk.
The editor reports both full node and edge snapshots back to the preview so
leaving Edit never flashes stale structure while the persisted reload lands.
The existing mounted-workspace guard remains the one-writer boundary: a live
Workbench canvas cannot also open as a dock canvas, and mounting that workspace
closes its dock tab. Because Workbench is route-keep-alive, off-route canvases
must also receive `isActive=false` so their global keyboard/paste handlers do
not compete with the visible dock editor. Inside AI Chat, a visible dock Canvas
keeps `isActive=true` for node lifecycles but owns keyboard/paste only after the
latest pointer or focus interaction occurred inside it; focusing Chat releases
those document-level handlers without unmounting the editor.

DOM review comments created inside an editable iframe node use the same active
Chat-target broker as node, DOM-selection, and Tab context. The full-page Chat
composer registers the review submission handler, so reviews never fall through
to a hidden workspace composer while `/chat` is visible.

Canvas selection is not chat context. Selecting a node only edits it; the dock
composer shows no chip for it and the turn does not carry it. A node joins a
turn through an inline @ mention, an "Add to chat" insertion, the ask bar, or
an explicit `contextNodes` list such as the Knowledge page's opened node.

The canvas ask bar (`NodeAskBar`, shown under one settled selected node) starts
as a small "Ask" chip; pressing it opens the input, and an empty input folds
back on blur or Escape. It sends a `prompt` insertion on the same path. The
turn is scoped to the asked-about node (`selected_nodes`), not to the
composer's current selection, and the sent text ends with a node chip
(`@[node:<id>|<title>]`) so the bubble and history keep the node id. Ask-bar
prompts join the current conversation; a new session per question lost the
thread's history. No surface sends `newSession` today. A prompt that carries
it makes `useSubmitPrompt` first call
`handleNewSession`, registers a cancellable request before awaiting its IPC,
holds the acknowledged prompt in state, and sends once
`conversationSessionId` (the key `sendMessage` uses) is the new session. That
key trails `activeSessionId` by a render; keying on the pointer sent the
prompt into the old conversation and then again into the new one. The send is
claimed in a ref so a repeated effect run cannot send twice. Unmounting first
reports the prompt as not sent even while creation IPC is pending, and invalidates
the lifecycle token so a late reply cannot park or send the prompt. Closing the
dock only hides it. Workspace replacement by a preview or background workspace
eviction can unmount the composer. The insertion queue's two-second timeout only
waits for handler registration; it does not bound a running submit handler.
The launcher does not use `newSession`: it
creates the session before it enters the chat page, so the page never shows
the previous conversation first (see `renderer-surfaces.md`, Launcher). Session previews (`session-preview.ts`) never cut a marker in half,
and `sessionTitleParts` shows an ellipsis for an older preview that did.
A visible full-page composer takes it first; otherwise the bridge opens dock
chat and holds the prompt until that workspace composer registers, with the
same timeout and pending limit as DOM reviews. The dock ChatPanel registers its
review and prompt submitters only after its conversation key exists
(`conversationReady`); registering earlier flushed a cold dock's waiting
submission into a `sendMessage` that refuses unkeyed sends. A refused send
keeps the text in the bar and reports the receipt.

Guards: `RightDock/__tests__/dock-chat-availability.test.ts`,
`RightDock/index.test.tsx`, `RightDock/__tests__/DockPanes.test.tsx`,
`RightDock/__tests__/CanvasPreview.test.tsx`,
`Canvas/hooks/useCanvasSyncEffects.test.ts`, `modules/canvas/document/__tests__/useCanvasDocument.test.tsx`, and
`Workbench/__tests__/ChatDockLifecycle.test.tsx`. Review routing is pinned by
`chat/ChatPageBody/__tests__/ChatPage.dom-review.test.tsx`,
`chat/ChatComposer/__tests__/useSubmitDomReviewComments.test.tsx`, and
`Workbench/__tests__/useChatInsertionBridge.test.tsx`. Ask-bar routing is
pinned by `chat/ChatComposer/__tests__/useSubmitPrompt.test.tsx`,
`chat/target/index.test.ts`, and `NodeAskBar/index.test.tsx`.

### Explicit Chat ↔ dock-tab context

A content tab being visible beside Chat is never implicit model context. The
user must add it through `@Tab` or the tab's Ask AI action. Full-page Chat
binds the dock to the visible conversation's scope: Workspace sessions share
their Canvas Dock; Global owns `__global_chat__` independently of the last
Canvas. Switching conversations within one scope keeps the same Dock session.
Preview tabs, selected tab and comparison layout are scope-owned; web metadata
and expansion persist across app restart. Scheduled-task routes retain their
existing Canvas routing. Interactive Global browser tools can omit
`workspaceId` to operate the published Dock scope; Canvas/node/resource tools
still require an explicit Workspace target. Exact tab activation cannot
silently override a full-page Chat conversation's Dock scope. Candidates use
the Dock store's actual `activeTerminalWorkspaceId`; publication waits for
that store to match the incoming scope so old tabs are never published under
the new scope during React's transition render.

Every node / DOM-selection / whole-tab dock-to-Chat action awaits a
`ChatDeliveryReceipt` and reports delivered, queued, unavailable, or failed
against its real target; a missing callback is never success.

Session citation markers are atomic Markdown inputs: protect the complete
`@[session:<storeId>:<sessionId>:<messageIndex?>|<label>]` marker before
Markdown rendering, then restore it for chip conversion. Store ids such as
`__global_chat__` and `__scheduled__-<taskId>` must reach the chip dataset
verbatim; repairing rendered `<strong>` fragments after the fact is not a
compatible parser. Guards: `mentions/mentions.test.ts` and
`__tests__/ChatMessages.accessibility.test.tsx`.

If the visible page composer is temporarily busy or registering, its context
insertion stays queued for that same composer instead of falling back to a
hidden dock composer. Whole-tab actions reuse `AgentContextTabRef` and the
shared `TabChatAction` rather than creating a second insertion path.

Tab mention markers retain `dockWorkspaceId` plus kind-specific resource
identity. Cross-scope transcript chips open a preview in the current Dock,
retaining the resource source; they do not change the conversation or Dock scope.
Within the same scope, if a cited web tab was closed, the dock deterministically reopens its persisted
URL and returns a distinct `reopened` receipt. Legacy or unsupported references
remain visibly stale rather than falling back to whichever tab is active.
Activation is acknowledged by the dock, so Chat shows progress/success instead
of failing silently. The composer also states its canvas capability:
global scope can edit a canvas only through explicit-target tools carrying a
workspaceId, while workspace scope has an ambient canvas target.
Editable composers expose `Automatic` / `Ask first`; Ask first is not advisory
copy — the main-process tool policy permits reads but gates mutating/command
tools through the clarification approval lane before execution.

Guards: `utils/chatPageDockTabs.test.ts`, `mentions/mentions.test.ts`,
`__tests__/ChatMessages.accessibility.test.tsx`, and
`__tests__/ChatInput.execution-attachments.test.tsx` under
`src/renderer/src/modules/chat/components/`, plus
`RightDock/useDockAgentBridge.test.tsx`.

File mentions show a short basename and type marker while preserving their
absolute path in the serialized mention and tooltip. Transcript rendering must
not prepend the workspace root to an already absolute path.

## Dock width policy

`RightDock/state/dock-width.ts` (`src/renderer/src/modules/dock/internal/RightDock/state/dock-width.ts`).

- On the canvas, the dock may grow to ~95% of the viewport — the canvas
  reflows behind it, so a near-full-screen dock is legitimate there.
- Every page route caps it by both the 70% ratio and a shell-aware remainder
  (`min(viewport * PAGE_MAX_VIEWPORT_RATIO, viewport - pageMinAppWidth)`).
  `App` supplies the current sidebar width plus a 440px route-content floor.
  At a 1200px viewport the maximum is therefore 520px with the 240px sidebar
  open, or 712px with its 48px rail; the page itself keeps about 440px in both
  states. Ratio-only clamping used to permit an 840px dock and leave the app
  in a 312px gutter even with the sidebar collapsed.
- Full-page Chat changes its session rail to an overlay with a ChatPage
  **container query**, not a window media query. The dock changes the page's
  actual inline size without changing `window.innerWidth`; viewport-only
  breakpoints therefore miss exactly the squeezed side-by-side state.

Explicit reading expansion bypasses the side-panel cap within the main work
area. `useDockReadingLayout` preserves the underlying side-width preference and
route inset; return restores both without changing the selected conversation.
Full-page chat already owns a left conversation/right Dock layout, so its
comparison picker offers content tabs only, never a duplicate AI pane. Two
webpages can use the main work area for comparison; return preserves the
original layout and conversation draft/session. Hidden underlying content
is inert while reading or comparing content.

Chat comparisons default to a 380px chat pane (or half of the available width
on smaller docks), giving the remaining width to the file/content pane.
Manual divider changes retain the chosen chat width as the dock grows; ordinary
content-to-content comparisons start evenly split. The policy supports chat on
either side. Guards: `RightDock/__tests__/split-chat-width.test.ts`.

**Two layers, kept separate.**

- `chosenWidth` — the dragged + persisted width the user chose.
- The rendered `clampDockWidth(...)` output — derived per route from
  `chosenWidth`.

Clamping the STORED value (`chosenWidth`) would silently discard a wide
canvas-mode dock width the first time the user opens a page route. Only the
rendered width is clamped; the stored preference survives a
canvas → page → canvas round trip untouched.

**Stable clamp identity.** The clamp function handed to `useDockSplitView`
must keep a STABLE identity — it is an effect dependency, and a per-route
identity would re-clamp on every navigation.

**Animation.** `.right-dock` animates `width` on the same curve as
`.app-body`'s `margin-right`, so a route switch moves the page edge and the
dock edge together. Drag-resize opts out of that animation via the
`.right-dock-resizing` class.

Tests: `RightDock/__tests__/dock-width.test.ts`, plus the capped-render case
inside `RightDock/index.test.tsx`.

## Main-side session integrity

`src/main/agent/service.ts` (`CanvasAgentService`) and its collaborators keep
one authoritative run and one session pointer per chat scope even when the
renderer fires concurrent, overlapping requests at it.

### Compaction checkpoints

Each turn rebuilds the model history from the stored transcript
(`sessions/run-session-context.ts`). A context compaction must therefore be
kept, or every later turn on a long session pays for another summarizer call.
`sessions/compaction-checkpoint.ts` keeps, per session and in memory, the
summary messages and how many stored messages they replace; the next turn
sends the summary plus the later stored messages. A checkpoint never covers a
stored message the compaction kept (including the turn's own ask), so a later
turn may repeat a little context but never loses any. It is dropped when the
covered messages change (edit, regenerate, truncation). After a restart the
first long turn compacts once and records a new one. Apply compactions through
`replaceRunMessages`, never by splicing the run history directly.
`run-session-context.ts` imports the module on first use, which keeps it out of
the main entry chunk and inside the main bundle ratchet. Guard:
`sessions/compaction-checkpoint.test.ts`.

### Prompt cache layout

Prompt caching matches on prefixes, so the system prompt holds only content
that stays stable across turns: the base prompt, execution mode and policy,
workspace doc, prompt profile, and memory. Per-message context (selection,
DOM selection, quick action, the canvas summary, `@` mentions, selected
plugins and apps, referenced tabs) rides in a `<turn_context>` block at the
start of the turn's model-facing user message (`agent/context/turn-context.ts`).
The store keeps the raw user text, and history is rebuilt from it each turn, so
earlier messages carry no stale block. Before this split, any selection or
node change invalidated the cached system prompt and the whole history. The
canvas summary in the block is capped (`agent/context/summary-budget.ts`) and
tells the model to search for the omitted nodes. Guards:
`context/turn-context.test.ts`, `context/summary-budget.test.ts`.

### Chat latency trace

The existing `canvas-agent-debug-trace` experimental feature records a bounded
performance breakdown for each native-runtime segment: session-lane wait, scope
activation (including a cold engine initialization), Canvas context/prompt
preparation, runtime-start delay, first stream activity, first text (TTFT),
runtime execution, Canvas response processing, and end-to-end duration. The trace is created only when the
feature is enabled and is shown in both the inline Debug Trace card and the
Agent Debug page; it adds no prompt or response content beyond the snapshots
that feature already owns. Timing starts in `CanvasAgentService.chatWithScope`,
so renderer prepare/subscribe IPC and the prepared turn's model-resolution call
are outside the reported end-to-end duration. Key contracts:
`src/main/agent/observability/debug-trace.ts`, `src/main/agent/service.ts`,
`src/main/agent/canvas-agent.ts`, and
`src/main/agent/run/engine-stream-callbacks.ts`. Guard:
`src/main/agent/observability/debug-trace.test.ts`.

Each trace records the runtime selected at the segment boundary. DevTools labels
the host-owned phases as `Canvas host` and the runtime-owned stream phases as
`Engine` or `Pi`; this follows `resolveAgentRuntime`'s actual result, so Pi being
enabled does not mislabel persona-role segments that still route to Engine.

### Single-flight scope activation

Canvas Agent scope activation must stay single-flight in
`src/main/agent/service.ts`. Cold history starts background warming while
other entry points may request the same scope, so an unguarded
check-then-initialize would create duplicate engines and make session switching
visibly stall.

Guard: `src/main/agent/__tests__/service-history.test.ts`.

### Runs are session-anchored: parallel conversations per workspace

A run is anchored to the CONVERSATION session the renderer was showing when it
sent — `requestContext.expectedConversationSessionId` — not to the scope's
"current" pointer. Two different sessions in the same workspace can stream
concurrently; a second run against the SAME session is rejected. A run without
a conversation session (legacy callers, e.g. scheduled tasks) keeps the old
per-scope exclusivity and blocks everything in the scope.

- `ActiveChatRegistry` owns IPC-visible run identity/abort/reconnect, gated by
  `(scope, conversationSessionId)` via `reserve(sessionId, scope, conversationSessionId)`
  and `hasConversationSession`.
- `SessionMutationCoordinator` serializes chat runs per `(scope, conversationSessionId)`
  (`runChat(scope, op, conversationSessionId)`). Pointer mutations only block
  when the TARGET session is streaming: `new`/`branch`/`rewind`/`delete`/`import`
  of the running session return `CHAT_SCOPE_BUSY`; `load`/`rename`/`pin` are
  allowed during a run on another session (that is the parallel feature).
- `CanvasAgent` anchors each run through `prepareRunSession` (`run-session-context.ts`):
  it reads the target session (current or newest archive, without moving the
  pointer), builds an INDEPENDENT `runMessages` context, and persists via
  `appendToSession` (queued behind the coordinator's per-scope tail so it never
  races an archive/load). Abort/relay/clarification are per-session via
  `CanvasRunRegistry` keyed by conversation session id.
- Renderer scope activity is only a UX mirror of this main-side state; it is
  not itself authoritative. `useChatScopeActivity` treats a run on a DIFFERENT
  conversation as not-busy, so the current composer stays enabled.

**prepare → subscribe → start.** Current senders must use this three-step
sequence: prepare reserves the run before returning (passing the anchored
conversation session); start upgrades that reservation and freezes the
main-resolved model into the persisted turn snapshot. A reservation owns the
run's `AbortController`, so a hard Stop latches even before start.

**Deleted-conversation guard (replaces pointer CAS).** Because a run no longer
follows the live pointer, main no longer CAS-compares it at start. Instead the
renderer's `expectedConversationSessionId` IS the run's anchor: if that
conversation was deleted while the message was in flight, the turn returns
`CHAT_SESSION_CHANGED` with the authoritative current session id, and nothing
is persisted. The keyed renderer must then fetch authoritative history, hydrate
that conversation without overwriting a newer live snapshot, and adopt its
session id; leaving the error on the rejected key strands the optimistic user
message in a conversation that no longer exists.

Guard: `src/renderer/src/modules/chat/components/ChatComposer/__tests__/useChatComposerController.test.tsx`.

**Switching conversations while a run streams.** The rail stays usable: picking
another session calls `disposeCurrentTurn` (via `useChatPagePendingSession`'s
`onAbandonCurrentTurn`), which drops this surface's UI lease — `releaseScope` +
`resetTurnState` — so `loading` clears and the newly shown conversation can send
immediately. The old run continues main-side, session-anchored; this surface
unsubscribes from its transient stream events. `ActiveChatRegistry` journals
renderer-facing events with a monotonic sequence and retains a settled journal
briefly; switching back loads durable history first, then `chatRunReattach`
replays every event after its cursor. History must become the baseline BEFORE
replay starts — reversing that order lets a late history fetch erase newly
replayed deltas. Reclaiming the run also changes `busyElsewhere` from true to
false while main still reports `active:true`; that ownership transition is NOT
completion and must never trigger a history refresh. Only an explicit
`active:false` for the same conversation may reconcile durable history. Scope
changes (different workspace) already dispose the turn via the `scopeKey`
effect.

**User-facing expectation (what this feature is FOR).** The mental model is the
same as Claude Code / ChatGPT multi-conversation concurrency, scoped to one
workspace's chat:

```
① Session A: send a long task ("write the weekly report")   → streams
② Switch to session B in the rail (or open another existing one) → A keeps
   running in the background, session-anchored
③ Session B: send another task ("organize my notes")        → starts immediately,
   both conversations run in parallel
④ Switch back to A any time                                  → missed events replay
   and live output resumes; while it is still running the rail shows a
   "Running / 运行中" marker (useScopeRunningSessions)
```

Explicit boundaries a user will hit:
- **Same conversation stays serial.** Sending into A while A streams returns
  `CHAT_SCOPE_BUSY` ("Another reply is already running for this chat scope.").
  This is by design — a second turn in the same thread would corrupt context.
- **New-session stays available while streaming.** Because a run is
  session-anchored, creating a session archives the running conversation and
  the run keeps writing to its archived copy — verified end-to-end
  (`newSession` returns ok while `getScopeRunStatus` still reports the run
  active; the archived session gains the full turn). The rail's New-chat
  button is only disabled during a pointer swap (`sessionLoading`) or when
  another surface owns the current session (`busyElsewhere`), not while this
  surface merely has a stream in flight. Other pointer mutations
  (rewind/delete/branch) still reject a RUNNING session because they would
  destroy or fork the run's own thread. A first turn stores nothing until it
  ends, so the store would reuse its "empty" session as the new draft; the
  coordinator passes `keepCurrent` for a running session so New chat gets a
  fresh draft and the run keeps its own (`service-session-mutation.test.ts`,
  `sessions/sqlite/store.test.ts`). The dock panel and the page both gate
  New chat on `sessionLoading || busyElsewhere` only.
- **One surface shows one stream.** After switching to B, A's output does not
  scroll on screen (it continues main-side and persists); switching back to A
  replays output emitted while it was hidden and resumes the live stream. The
  rail's Running marker is the "it is still working" affordance.
- **Parallel is within a workspace.** Different workspaces / global chat were
  already parallel; this feature adds the same guarantee for different
  conversations inside one workspace.

Verify with the mock stream: `PULSE_CANVAS_PERF=1
PULSE_CANVAS_PERF_INTERVAL_MS=250` keeps a `__pulse_perf_chat_stream__` turn
streaming ~2.5min, long enough to exercise the switch (see
`perf-chat-replay.ts` for the env overrides). The replay bypasses the run
coordinator and session storage, so it cannot verify New chat or the Running
marker; use a real (or slowed mock) model turn for those.

### Explicit conversation branching and naming

The reply toolbar branches through the selected assistant message (`index + 1`
as the exclusive prefix end). It never sends a replacement prompt. The composer
vetoes duplicate clicks and running/loading conversations. Main serializes the
mutation, verifies the supplied source session is still current, reloads its
durable messages, and rejects stale indices before creating the branch. The
original conversation remains intact.

`useChatSessions.handleBranchSession` uses the ordinary guarded thread fetch to
hydrate and select the acknowledged branch, then refreshes the list. A late
acknowledgement cannot replace a newer selected conversation; a rejected branch
must not adopt the different current pointer returned with the error.

The Dock session menu and full-page rail share `ChatSessionRailItem`: hover or
keyboard focus reveals pin/rename/delete, rename stays inline, and delete needs
inline confirmation. Menu navigation pauses during row editing so Escape cancels
the edit rather than closing the menu; IME confirmation must not submit a rename.
Failed saves retain the draft, and saved titles take precedence over first-message
previews in the header. Shared toolbar buttons must opt into the existing
hover/focus pointer-event rule; the toolbar container remains non-interactive
so it does not intercept text selection.

Guards: `__tests__/service-session-mutation.test.ts` under `src/main/agent/`,
`modules/chat/sessions/useChatSessions.test.tsx`,
`ChatComposer/__tests__/useChatComposerController.test.tsx`,
`ChatPanel/__tests__/ChatHeader.rename.test.tsx`, and
`ChatMessages/__tests__/ChatMessages.accessibility.test.tsx` under renderer chat.

### Input during a running turn

Run input is host-managed and therefore works for every runtime, including
Engine and Pi. While a turn runs, the normal send arrow queues the draft and
the accepted message appears in a compact row above the composer. Each row can
be removed or Steered; Steer moves it ahead of follow-ups, stops the active
turn, and sends normally after stop completion. Queue otherwise waits for the
active turn to settle, then uses the ordinary prepared-turn path.
Pending text and its context snapshot are kept by scope + conversation across
chat-surface remounts. Delivery pauses while that conversation has no mounted
chat host and resumes when it returns; it is not a durable app-restart queue.
Enter takes the same run-input path as the Queue button while a turn runs,
behind the same session-loading veto. Manual Stop clears pending input (both
surfaces pass `abortAndClearQueue`, never the raw abort); Steer keeps its
stop-and-continue behavior. Draft attachments stay untouched because run
input is text-only. Guards:
`src/renderer/src/modules/chat/runtime/useChatRunQueue.test.tsx` and
`ChatComposer/__tests__/useChatComposerInput.submit-veto.test.tsx`.

### Edit and regenerate

Edit and regenerate replace a user turn inside the same conversation; they do
not branch or move the scope pointer. Regenerate maps the clicked assistant
(or stopped/failed) message to the user turn it answered. The renderer sends
that turn with `truncateAt`, and `ConversationRuntime` cuts its own history at
that index under the turn lease, so the pre-turn save replaces the durable
messages. The turn's attachments and its recorded `contextSnapshot` (selection,
tabs, plugins, execution mode) are resent, not the current selection. A stale
index, or a failed pre-turn save, returns `CHAT_RECOVERY_REJECTED`. Main then
restores its previous history, so a later send cannot persist the cut. The
renderer restores its optimistic truncation.
Guards: `useConversationRecovery.test.tsx` and `conversation-runtime.test.ts`.

### Clarification serialization

Node-creation approvals carry an optional `nodePreview` through the shared
clarification request and renderer snapshot. The preview is separate from the
truncated parameter excerpt and reuses passive, read-only node bodies; terminal,
agent, webview and plugin runtimes must not mount before approval. Web images
and other nodes that have no passive body still carry `nodeSummary` (title,
type, and the http(s) host of `data.url`). The card shows that summary, with the
host beside the title and type. The node-creation question, the not-approved
sentence, and the timeout sentence use catalog keys (`chat.nodeQ`, `chat.no`,
`chat.to`). Other ask approvals keep the English `question` string. That string
stays on the request as a fallback. A timer resolves `timeoutAnswer`
and the tool result says the call timed out and was rejected. A user rejection
and an abort still use the default answer and say the call was not approved.
The session button for node creation says it covers later new-node creations
in this chat. That grant is one key for every new-node tool, including CLI
node creation. It does not cover other tools, and it does not cross chats.
Parameter details start collapsed and scroll independently of the approval
actions.
Image paths are checked at node-data construction and again in the image body;
non-string paths use the empty-image state. Preview IPC failures fall back to
the validated original path. The approval card contains render and lazy-load
failures inside a preview-only error boundary, so its details and decision
buttons remain available. A new request resets that boundary.
Guards: `approval-node-preview.test.ts` (`src/main/agent/`),
`agent-tool-policy.test.ts`, `ImageNodeBody/index.test.tsx`,
`ChatClarificationCard/index.test.tsx`, and
`ChatToolCalls/__tests__/ChatToolCallDetails.test.tsx`.

The renderer has one visible approval card, so main must serialize
concurrent clarification requests and start each timeout only when that
request becomes visible. Answering one request must reveal, not clear, the
next queued request.

Guard: `clarification-registry.test.ts`
(`src/main/agent/run/clarification-registry.ts`).

### Fail-closed conversation pointer changes

Conversation pointer changes are fail-closed.

- Archive publication and the replacement current-session write must
  complete before the in-memory pointer advances.
- Queued persistence failures must remain observable through `flush()`,
  while the serialization tail stays usable for repair.
- Archive filenames must remain collision-safe even when timestamps and
  titles match.
- Once a promoted session is durably current, cleanup of its stale archive
  copies is best-effort: a cleanup failure must not report that the already
  committed pointer change failed.
- Deleting the current session reverses that order: stale data copies are
  removed before publishing the replacement pointer, while post-commit
  metadata cleanup is best-effort.

Guard: `src/main/agent/__tests__/session-store.test.ts` (source:
`src/main/agent/sessions/store/session-store.ts`).

### Chat image upload bounds, attachment retention, failed-turn persistence

Chat image uploads are bounded again in main before a prepared run is
accepted.

- Explicitly removing a ready draft attachment deletes its saved file.
- Clearing a successfully sent draft must retain the file, because session
  history references it.
- Native runtimes must treat the context's final user frame as the complete
  model-facing current turn. It carries attachment paths and inspection
  guidance that the plain composer text does not; seed it zero times and
  prompt it exactly once, including for image-only turns.
- A failed turn must persist the live tool-call snapshot and settle
  unfinished tools so reload matches the streamed UI.
- The built-in Engine backend opts into `LoopOptions.errorMode: 'throw'` so a
  terminal Provider failure or `finishReason: 'error'` reaches Canvas
  failed-turn persistence instead of becoming assistant prose. Engine preserves
  a terminal stream error when the SDK later masks it with a no-output wrapper;
  its default return-string mode remains unchanged for other hosts.

Guards: `useChatAttachments.test.tsx`
(`src/renderer/src/modules/chat/attachments/useChatAttachments.ts`),
`segment-execution.test.ts`, `chat-protocol.test.ts`, and
`chat-failure-persistence.test.ts` (all under `src/main/agent/`), plus
`src/main/agent/backends/pi-agent-harness-backend.test.ts`.

### Full-screen chat rail projection

The full-screen chat rail is one stable cross-scope projection.

- Do not swap per-scope list caches into it.
- Do not fetch a list while `loadSession` is promoting an archive — either
  path can duplicate/reorder rows under the pointer and move the scroll
  position.
- Commit the current and other lists together after promotion.

Guards: `src/renderer/src/modules/chat/sessions/useChatSessions.test.tsx` and
`src/renderer/src/modules/chat/components/ChatSessionsRail/__tests__/ChatSessionsRail.test.tsx`.

### Stable chat-target fallbacks at the app root

Chat-target registration is synchronously observed at the app root. Props
that feed a mounted `ChatPanel` target or its registered handlers must use
stable empty-collection fallbacks. An inline `[]` makes the target
unregister and re-register on every broker-driven root render, reaches
React's maximum update depth, and clears the renderer.

Workbench's node fallback is a module constant, and is
covered by `Workbench/__tests__/ChatDockLifecycle.test.tsx`
(`src/renderer/src/app/shell/Workbench/__tests__/ChatDockLifecycle.test.tsx`).
Knowledge chat applies the same stable-fallback rule, but is NOT exercised by
that guard.

## Evidence

Primary regression suites live in:

- `src/renderer/src/modules/chat/sessions/useChatSessions.test.tsx`
- `src/renderer/src/modules/chat/components/ChatComposer/__tests__/useChatComposerInput.submit-veto.test.tsx`
- `src/renderer/src/modules/chat/components/__tests__/ChatSessionLoading.test.tsx`
- `src/renderer/src/modules/chat/components/ChatSessionsRail/__tests__/ChatSessionsRail.test.tsx`
- `src/renderer/src/modules/dock/internal/RightDock/__tests__/dock-content-tabs.test.ts`
- `src/renderer/src/modules/dock/internal/RightDock/index.test.tsx`
- `src/renderer/src/modules/dock/internal/RightDock/__tests__/dock-width.test.ts`
- `src/main/agent/__tests__/service-history.test.ts`
- `src/main/agent/run/active-chat-registry.test.ts`
- `src/main/agent/run/prepared-chat.test.ts`
- `src/main/agent/run/chat-protocol.test.ts`
- `packages/storage/src/sqlite/conversations.test.ts`
- `src/main/agent/__tests__/service-session-mutation.test.ts`
- `src/main/agent/run/clarification-registry.test.ts`
- `src/main/agent/__tests__/session-store.test.ts`
- `src/renderer/src/modules/chat/attachments/useChatAttachments.test.tsx`
- `src/main/agent/run/chat-failure-persistence.test.ts`
- `src/renderer/src/app/shell/Workbench/__tests__/ChatDockLifecycle.test.tsx`


Markdown layout ownership: `.chat-md` owns normal HTML whitespace, and the
message body owns the readable-width cap. Do not put `white-space: pre-wrap`
or a second percentage width cap on `.chat-message-content`: folder previews
can load Markdown CSS before Chat CSS, reversing their previous order and
turning serialized HTML newlines into blank lines. Code blocks retain their own
whitespace rule. Guard: `MarkdownContent/__tests__/MarkdownStyleIsolation.test.ts`.


## Ordered assistant content

New assistant messages carry optional `contentBlocks`: public text blocks and
stable references to entries in `toolCalls`, in first-observed event order.
`src/shared/chat-content-blocks.ts` owns immutable block updates and adjacent-tool
grouping. Tool results resolve by call ID in their original position, never by
completion order. The text batcher must flush before recording a tool start.

`content` remains the plain-text projection for existing history/search/copy
consumers. Messages without `contentBlocks` use the legacy grouped-tools display;
never infer chronology for old sessions. The runtime persists the agent's final
assistant messages (including role sanitization), and completion delivers those
same messages to the renderer so reload cannot restore discarded text. Failure
snapshots preserve observed text/tool ordering while settling unfinished tools.
Successful segments also settle unresolved calls as failed and close input
streaming before saving final messages. Otherwise, final messages replace the
renderer’s settled snapshot with a stale running tool. Stopped calls keep their
cancelled status.

Guards: `src/shared/chat-content-blocks.test.ts`,
`src/main/agent/run/chat-failure-persistence.test.ts`, conversation-runtime tests,
and renderer conversationStore/useConversationRuntimeStream tests.
