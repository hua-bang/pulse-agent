# Renderer surface governance

How full-app surfaces (drawers, docks, overlays, modals) are organized in
`src/renderer`, and the rules for adding new ones.

## The two-region model

The workbench has exactly two side regions plus a modal tier:

```
┌────┬───────┬──────────────┬──────────────────────────────┬───────────┐
│Rail│ Panel │ Reference    │ [tab][tab][+]  workspace tabs│ RightDock │
│    │(work- │ Drawer       │ Canvas                       │ ┌───────┐ │
│    │spaces,│ (left,       │   + canvas chrome            │ │Chat│▦│🔗│ ← tabs
│    │layers)│  in-flow)    │     (floating toolbar,       │ ├───────┤ │
│    │       │              │      zoom, fullscreen chip)  │ │ pane  │ │
│    │       │              │   (canvas reflows: dock      │ └───────┘ │
│    │       │              │    reserves its width)       │           │
└────┴───────┴──────────────┴──────────────────────────────┴───────────┘
                 modal tier: workspace settings drawer, command palette,
                 app-shell dialogs / toasts (above everything)
```
- **App rail and sidebar panel** (`app/shell/Sidebar`). The 48px rail
  (`SidebarRail`) is always visible and owns app navigation: Pulse Agent,
  Workspaces, Knowledge, Plugins, Scheduled, plugin nav items, global MCP Apps, and
  Settings at the bottom. The toggle above Settings (a chevron with no visible
  label, beside Settings on the wide rail) widens the rail to 240px with a label beside each icon, and the choice persists
  (`useRailExpanded`); `App` adds the rail width to the dock's left inset,
  so the CSS widths and `App` constants change together. Only the wide rail
  lists workspaces, under the nav items and the global MCP Apps, with the
  same 13px text as the labels; the narrow rail relies on the workspace tabs, their picker, and
  the launcher. Folders start collapsed on launch, except the one holding
  the active workspace. Pulse Agent stays current on the launcher and chat routes;
  there is no separate Home button. On those two routes it opens the
  launcher. Elsewhere it resumes the last conversation shown on the chat page
  in this run, or opens the launcher when there is none
  (`useChatNavigation` `enterPulseAgent`). The panel next
  to the rail holds only canvas Layers, with no brand row: it hides off the
  canvas route or when the canvas has no nodes, without changing the saved
  collapse preference. While the canvas nodes load, the panel stays open, so
  a reload does not shift the canvas. Only the user's toggle slides the panel;
  it lands at once when the canvas gains or loses its nodes
  (`useLayersArrival`). The Layers header carries the collapse button.
  Workspace row
  actions (rename, settings, export, delete) sit in one portaled "more" menu
  so hover does not cut the name short. The Workspaces button toggles the
  panel on the canvas route and returns to the canvas elsewhere. Guards:
  `SidebarRail.test.tsx`, `Sidebar/__tests__/`.
- **Workspace tabs** (`app/shell/WorkspaceTabs`) sit above the canvas route.
  A workspace that becomes active opens a tab; tab order persists in
  `localStorage` (`pulse-canvas.open-workspace-tabs`), and tabs of deleted
  workspaces drop. Closing a tab never deletes the workspace: closing the
  active tab shows its neighbour, or the launcher when none is left. `+` opens
  a picker (`WorkspacePicker`): every workspace in recency order with a
  filter (Enter opens the first match), New workspace, and Pulse Agent (the
  launcher). While the panel is collapsed, the bar shows a sidebar toggle at
  its left, because the rail's Workspaces icon does not read as a toggle. The
  bar loads lazily (startup bundle budget) behind a same-height placeholder.
  The bar, its placeholder, the sidebar header, the dock tab strip, and the
  chat page top bar all use `--app-topbar-height`, and the tabs are 30 px
  pills like the dock tabs, so their bottom borders and centre lines align.
  Tab width follows Chrome: every tab is 200 px wide and all of them shrink
  together when the bar is crowded, down to 120 px, after which the list
  scrolls. The width counts the dock's `--right-dock-inset` as bar space
  (`cqw` plus the inset, divided by `--tab-count`), so switching between a
  workspace with the dock open and one without it does not resize the tabs;
  the list scrolls instead and keeps the active tab in view. The tabs set
  `width`, not `flex-basis`, because the list sizes itself from its children. Closing a tab with the pointer keeps the other
  tabs at their width until the pointer leaves the bar, so the next close
  button stays under the pointer. A divider separates two plain tabs, and
  the active tab has the same soft fill as the dock's active chat tab.
  Below it, `.canvas-route__body` is a row that holds the Library drawer and
  the canvas side by side; without it the drawer stacked above the canvas.
  Guard: `WorkspaceTabs/index.test.tsx`.
  The canvas route stays mounted under `display: none` on other routes, and
  background workspaces are hidden the same way. Node code that measures DOM
  size must skip hidden canvases (`useWorkspaceActive()`), because a hidden
  element measures 0. Text nodes once saved that 0 size on every route switch
  and measured again on return, so each switch re-saved the workspace and
  re-rendered every node. On show, text nodes also skip the size read when the
  node did not change while hidden. Guard: `TextNodeBodyLazy/index.test.tsx`.
- **Launcher** (`/home`, `app/shell/Launcher`, lazy) has an ask box with a
  scope picker (global or one workspace) and starter prompts, recent
  workspaces, and recent non-empty chats across scopes
  (`agent.listAllSessions`). The global scope reads "General". A question
  checks model setup, creates a new session in its scope (`agent.newSession`), then enters
  the full-page chat on that session, and submits once the page composer
  registers with the chat target broker (`chatPageTarget.ts`, retried for up
  to 5 s). Entering first showed the scope's previous chat until the swap. If
  the session fails, the launcher keeps the question and shows an error.
  The ask box is a contentEditable field with the chat composer's `@` and
  `/` popup (`modules/chat/mentionInput.ts`, a secondary entry so the popup
  stays out of the startup chunk). The chat composer and this field share
  `useMentionPopup`; the field keeps its own text, with no shared draft or
  attachments. Picking a workspace scope asks the workbench to load its
  nodes (`ensureWorkspaceNodesLoaded`, as the chat page does), so `@` lists
  its cards. The chips' context (`collectEditableContext`) travels with the
  prompt as `ChatPromptSubmission.context`, and the page's `useSubmitPrompt`
  lays it over its own context.
  `useChatNavigation` commits the entry target with `flushSync` before it
  sets the location: wouter's location store
  re-renders synchronously, so the page otherwise mounted on the previous
  target, loaded that session, and dropped the new empty draft. A recent
  chat reopens in its owning scope, and "View all" enters the chat page with
  its session list shown (`ChatPage` `sessionListRequest`). The launcher mounts
  on its first visit and stays mounted behind hidden routes. Its question,
  mention chips, scope, and submission lock survive Settings and failed
  delivery. Each return to the launcher reloads its recent workspaces
  and recent chats (`useLauncherData` `active`); loading them once on mount
  left chats from other routes missing. Model setup is checked before creating a session. Delivery waits
  for that exact session and does not retry a rejected submission. The page fits
  the window: two rows of three hold the five latest workspaces and New, and only the
  recent chats list (up to 20 rows) scrolls. A chat row is one line in a
  bordered list: the title on the left, and the place (General or the
  workspace) and time muted on the right. The page itself scrolls only
  when the window cannot show two chat rows. Workspace cards follow the recency list
  that the tab bar records (`app/shell/recentWorkspaces.ts`). A card preview
  uses the node snapshot this window already holds. For any other recent
  workspace it uses `store.summaries` (`canvas:summaries`,
  `src/main/canvas/summary.ts`): the node count and the first six card boxes
  with shortened titles, read from the stored layout only, with no migration,
  write, or watcher. The launcher never calls `store.load`, which returns full
  node payloads and starts file watchers. A preview shows the first three
  cards as small cards with their real titles and a type-colored top edge
  (`toThumbCards`), not a scaled minimap, which shrank real canvases to
  specks. Previews are never mounted nodes or webviews. The floating chat
  launcher hides here and on settings (`shared/dock/dock-chat-availability.ts`),
  and the RightDock is `hidden` on both routes: it stays mounted so terminals
  and chats survive, but shows no panel, strip, or reserved width. Guards: `Launcher/index.test.tsx`,
  `src/main/canvas/__tests__/summary.test.ts`.
- **Brief entry.** The empty-canvas hint loads on demand. Write the brief creates a localized Project brief note with
  Goal, Context, and Done when sections. It activates the existing file editor
  and focuses it when ready. After creation, a compact, dismissible row keeps
  Connect a project and Start a coding agent available for this mounted visit.
  It does not require completing onboarding. Guard: `CanvasOverlays.selection.test.ts`.
- **Chat references.** Adding a canvas node to chat reveals it beside the actual
  dock and canvas bounds. `useCanvasFit.revealNode` loads its observer only for
  that action, then pans the viewport through
  dock reflow without changing scale, node positions, or selection. A pointer
  or wheel interaction releases that temporary visibility request. Guard:
  `modules/canvas/runtime/useCanvasFit.reveal.test.tsx`.
- **Route transitions.** Route changes (wouter `aroundNav` in `main.tsx`),
  workspace selection (`useWorkspaceActions.select`), and settings sections
  run through `runViewTransition` (`shared/viewTransition.ts`), a view
  transition that cross-fades the old page into the new one. The old page
  stays on screen until the new one is committed, so no blank frame shows.
  While a transition runs, `.app-view-transition` names the sidebar and the
  visible route view, so they morph width together; the snapshots keep their
  own size and are clipped, never scaled. A call made inside a running
  transition callback applies at once, and reduced motion turns the
  transition animations off in CSS. RightDock still sets `right-dock-resizing` for the first frame
  of a route change, as on a workspace switch, so the DOM lands in place and
  the transition, not a CSS width transition, carries the motion. Only the
  user's own panel or dock toggle animates in CSS. Page chunks (launcher,
  chat, settings, plugins, scheduled) use `preloadableLazy` and load while
  the app is idle after startup (`preloadRoutePages`). A loaded chunk renders
  in the first frame, so the transition does not fade into a blank fallback.
  The entry chunk gzip gate has almost no headroom, so keep this path small.
- **Settings page** (`/settings?section=<id>`, `routes/SettingsRouteView`).
  App settings are a full page, not a drawer. Opening remembers the origin
  route and closing returns to it (`app/App/useShellNavigation.ts`). The section
  accepts both hash query links and Wouter navigation's browser search; unknown
  sections fall back to Models. Workspace settings stay a modal drawer.
- **Left region — Library.** `ReferenceDrawer` is the only left-side
  container. Its card browser combines workspace node metadata, artifacts
  (`artifact:list-all`), and saved references (`references.json`, owned by
  `Workbench/useReferenceEntries`). Workspace source, content type, and search
  are independent filters; adding a URL is a separate header action.
  Cards render in a bounded scroll window without mounting full editors.
  Dragging a node card onto the canvas creates a reference at the drop point,
  retaining the source workspace/node identity without moving the source.
- **Canvas references.** A reference node with `ref.kind: 'workspace'` shows a
  whole other canvas, read-only. The canvas right-click menu ("Canvas
  reference", a hover submenu of workspaces) and a sidebar workspace drag
  both create one. The submenu stays a DOM child of the menu so Popover's
  outside-press dismissal ignores it. The current
  canvas is never offered. The card draws the live layout when that canvas is
  loaded in this window, else the stored boxes from `store.summaries`.
  Double-click or Open source switches to that canvas; a deleted workspace
  shows a deleted state. It joins chat only through @ or Add to chat, and the
  agent reads it as that canvas's card list (`context-builder.ts`).
  Clicking opens an in-drawer detail page; back restores the filter and scroll
  position, and previous/next follows the browsing result snapshot. Content
  records load on demand. Visited web previews retain their guest layout
  behind the opaque, inert browser overlay when returning to cards.
  Artifact details must use the same positioned, full-height preview slot as
  retained web pages; an unpositioned card cannot cover their stacking layers.
  Opening in Dock is explicit. Artifact previews resolve in their storage
  scope; cross-scope pin-to-canvas stays disabled because the mirror resolves
  in the host workspace. New source browsing surfaces belong here, not in a
  new drawer. Sidebar Layers owns the canvas spatial tree; `/nodes` owns
  full-page knowledge node management. Knowledge is one rail entry: `/nodes`
  (list) and `/graph` share it and switch through `KnowledgeViewTabs`, so the
  graph gets no rail button of its own. Both pages import the shared
  `workspace-nodes/internal/index.css` themselves; it used to arrive only with
  the detail panel, and a list opened first rendered at zero width.
- **Right region — `RightDock`** (`modules/dock/internal/RightDock`): ONE tabbed
  panel whose first tab is the **pinned chat**; preview surfaces open as
  additional tabs — artifacts (`modules/artifacts/tab.ts`)
  and the link preview (`modules/dock/internal/LinkDrawer` → `LinkTabView`).
  `DockStore` owns the policies:
  - **the tab strip only renders when a preview tab exists** — chat alone
    looks like a plain chat panel (and the migration was invisible to
    chat-only users);
  - chat is pinned and non-closable; collapsing the dock (strip's `⇥`,
    chat header's close, toolbar chat toggle) keeps every tab alive;
  - chat activity while another tab is visible sets an unread dot on the
    chat tab, cleared on activation;
  - artifact tabs are deduped by `(workspaceId, artifactId)` — opening
    an already-open artifact re-activates its tab;
  - all preview tabs belong to the Dock scope where they were opened;
    switching scope restores its own tab order, focus and comparison layout.
    Global Chat has its own scope, independent of the active Canvas.
    `resolveDockWorkspaceId` (`RightDock/state/dock-workspace.ts`) binds
    RightDock to `activeWorkspaceId` only on workspace-scoped routes (`canvas`,
    `nodes`, `graph`); plugin and global routes (`plugin`, `chat`, `skills`,
    `settings`) resolve to `GLOBAL_CHAT_STORE_ID` so the sidebar terminal
    defaults to the local host instead of inheriting a VPS workspace
    (guard: `RightDock/state/dock-workspace.test.ts`);
  - link tabs are deduped by exact URL within their owning scope.
    They persist their URL, title, favicon, and last active tab in renderer
    local storage, so reopening the app restores that workspace's browser
    session; terminal and other transient preview tabs do not persist;
  - closing the active preview activates its right neighbour, falling back to
    chat. From dock chrome, Escape collapses an active web tab, closes a
    reconstructible content/terminal tab, and leaves pinned chat alone;
    Escape inside a web page remains page-owned;
  - collapsing keeps every tab and the active pointer. Activating the active
    tab on a collapsed dock shows it again, so `expand()` restores the dock on
    the tab it had. `app.togglePanels` (Mod+Shift+F; plain F stays node focus)
    hides the sidebar and the dock together and the next press restores only
    the panels that were open (`app/shortcuts/usePanelsToggle.ts`);
  - web and terminal tabs can enter comparison with the pinned chat: content
    stays on the left and Pulse AI on the right; ordinary tab selection replaces
    the focused pane and leaves the other in place. Clicking a pane selects it
    as the replacement target; explicit placement can choose a side directly, and closing paired content exits comparison;
  - browser tabs mount lazily on first visibility, so restored hidden tabs and
    a collapsed dock do not create cold guests. Resident tab contents stay
    mounted in the background and hide via `visibility` (never `display: none`
    — Electron detaches a `<webview>` guest when its layout collapses). L3
    Memory Saver may explicitly discard a clean, reloadable frozen guest and
    later restore its URL/scroll; see `dock-browser.md` for that lifecycle plus
    navigation, identity, retention, focus, shortcut, and overflow contracts.

  Layout: the dock is a fixed element on `--layer-dock` that stays
  mounted while collapsed. On workbench routes it reserves its width via
  the `--right-dock-inset` custom property consumed by `.app-body`, so it
  behaves like an in-flow column and page content remains fully visible.
  Only Canvas shows a workspace chat. Every other route with the floating
  launcher (Nodes, Graph, node detail, Plugins, Skills, the Scheduled list,
  MCP apps and plugin routes) reuses this pane with the global agent scope
  (`resolveKnowledgeChatRouteContext`), so it never borrows the last canvas's
  conversation. Knowledge routes add their own empty-state prompts
  (`knowledgeMode`). The detail page passes its node as context and offers an
  Ask AI header button; the Nodes list and Graph start with no automatic
  context. The chat header shows the scope as a badge beside the title: the
  workspace name on Canvas, "General" elsewhere (`ChatHeader` `scopeBadge`).
  The Skills page follows its library selector: one canvas's library keeps
  that canvas's chat (its skills and skill tools live there), the global
  library uses the global chat. On routes with the global chat, insertions
  made while the dock is collapsed open that chat instead of a hidden
  workspace chat (`useChatInsertionBridge` `waitForGlobalChat`). A scheduled
  task chat shows a "Back to page chat" bar and closes on any route change
  (`closeScheduledChat`).
  A Scheduled list row's Ask AI sends that task to the global chat as
  context (`scheduledTasks`, rendered for the model by
  `scheduled-task-context.ts`); it clears on any route change.
  On the Skills page, the skill last shown in a dock tab is context for
  whichever chat the page uses, while its tab stays open and it belongs to
  the selected library (`usePublishOpenSkill` → `shared/skillChatContext.ts`,
  rendered by `skill-context.ts`); leaving the page clears it.
  Context the agent receives is always shown as chips above the input,
  including Canvas's selected nodes, the open MCP app and the open skill (no remove button;
  they follow the page). `/chat` on the global scope offers the same knowledge node and
  tag @ mentions as the dock (`app/App/ChatRoute.tsx`, lazy so the node list
  stays off the startup chunk).
  Workspace ChatPanels remain mounted but hidden while that global instance
  is visible, and the Nodes route itself is kept alive so filters and scroll
  survive a detail-page round trip.
  Global knowledge-node context is read-only by default. AI Summary writes the
  generated summary through the dedicated metadata update path; interactive
  global chat may mutate a selected workspace only through explicit-target
  tools carrying a workspaceId, while the global knowledge context itself
  remains read-only.
  The dedicated `/chat` route hides the dock chat tab to avoid duplicating
  the full-page chat surface. Chat internals stay owned by `Workbench`,
  which portals its per-workspace `ChatPanel` instances into the dock's
  chat pane (`useRightDockChatHost`) — the portal escapes the keep-alive
  router's `display:none` wrapper, so chat state survives route switches.
  Canvas tabs default to read-only on ordinary workspace docks and direct
  editing to the main canvas. On the dedicated `/chat` route (where the main
  canvas route is hidden), every workspace is selectable in `Open canvas`
  (including the active workspace and workspaces with live terminals):
  mounted workspaces borrow their single live `Workbench` `<Canvas>` via a
  stable portal root (`WorkspaceCanvasHost` + `CanvasDockHost`) without
  unmounting or evicting, and unmounted workspaces open directly in canonical
  `Canvas` edit mode (`defaultEditing`). Route-derived permission is transient
  and never part of `DockState`; leaving `/chat` returns borrowed canvases to
  the main workbench and closes conflicting mounted canvas tabs.
  Switching between the read-only and edit modes keeps the tab's viewport: Edit
  starts from the preview transform (`Canvas initialViewport`) and reports its
  settled local pan/zoom back (`onViewportChange`). Neither mode re-fits on the
  switch. Both modes share the main Canvas bottom chrome: read-only renders
  `ZoomIndicator` in the same `canvas-bottom-chrome__left` slot, and that row
  keeps the floating toolbar's height. Only the mode badge and the edit-only
  creation toolbar differ, and both are overlays. Guards:
  `RightDock/__tests__/CanvasPreview.test.tsx`,
  `Workbench/__tests__/WorkspaceCanvasHost.test.tsx`,
  `Canvas/bottomChromeRow.test.ts`.
- **Modal tier.** The workspace settings drawer (`ui/Drawer` shell), the
  command palette, and app-shell dialogs/toasts (the
  centered ones now share the `ui/Modal` shell). These are modal with
  backdrops and sit above both side regions.

## Local folder previews

`RightDock/FolderDockTab` owns one folder preview tab per Dock scope.
The creation menu opens the workspace-bound root without a picker; an
unbound scope asks once, then reuses its existing folder tab. Opening a
different root replaces the same tab and clears its file selection. Opening one never changes the workspace root or agent cwd.
Selection survives scope switches in memory; folder tabs are not restored
across application restarts. Directory expansion reads one level, explicitly
including hidden files, while existing mention-picker listing defaults remain
unchanged. Refresh reloads expanded directories and the selected preview.
The root header can create files or folders, and each tree row exposes
hover/focus actions for rename and moving to the system Trash; directory rows
also create children. Names are entered inline with Enter/Escape semantics.
Main-process mutations are confined to the opened root (including real-path
checks for parent symlinks), never overwrite an existing entry, and reject
renaming or deleting the root itself. Every mutation passes the existing dirty
draft guard, refreshes the affected directory, and remaps or clears the selected
preview when its path changes.

Read-only source files use the existing highlight.js language set with line numbers;
Markdown switches between rendered content and source, and images reuse the
image preview service. The main-side `file:preview` contract bounds UTF-8 text
reads and rejects non-regular, binary, invalid-encoding and oversized files.
VS Code actions use the existing file helper for either the selected file or
the root folder (click the root breadcrumb to clear file selection first).

The icon-only conversation action delivers an absolute-path file mention
through ChatTarget's `file` insertion, shared by page and dock composers.
Directory rows and the root header expose a hover/focus conversation action.
It uses the same delivery path with `isDirectory`, preserving a folder mention
and absolute path; clicking this action does not toggle directory expansion. It
only updates the draft. First use reveals chat and waits for a same-scope
composer; navigation cancels pending delivery. Busy page targets queue their own insertion; hidden
dock chat is never used as fallback. Guards: `FolderDockTab/__tests__/`,
`RightDock/__tests__/dock-folder-tabs.test.ts`, and the ChatTarget and composer
scope-draft suites.

Local code/text files open directly in a lazy CodeMirror surface. Markdown
defaults to rendered preview; its source toggle opens the same editor. There
is no edit-mode toolbar. A save dot appears only for a dirty draft, and a
floating Undo/Redo pair appears once editor history exists. Find opens a compact
upper-right panel with match options, count, previous/next, and close; replacement
controls are collapsed by default. The panel uses CodeMirror search commands and
its lifecycle, with React controls mounted through the shared Portal. Native
`findNext` selects the search field; live query updates must restore the input
caret/selection and skip navigation during IME composition. Validate sequential
character entry, not only bulk input.

The editor uses CodeMirror core directly plus a small set of legacy stream
modes for common source and config formats. Do not restore `language-data` or
the full React wrapper: both enumerate broad language and editor dependency
trees, inflating total renderer JS and the packaged ASAR even though the editor
itself is lazy. The startup-graph boundary test and bundle/package performance
gates cover both halves of this contract.

The
`DockStore.folderEditor` state owns one draft per scope, retaining it through
workspace unmounts. File/root changes and every tab-close path pass its dirty
check; Save, Discard, and Cancel resolve the deferred transition. Refresh,
external-editor opening, and adding a file to chat use the same check so they
do not silently consume stale on-disk text. These drafts are memory-only.

`fileEditor.save` is registry-owned and handled only inside the file editor
surface. Save uses the byte version returned by `file:preview` and the main
`file:save-preview` operation. Conflicts and write failures retain the draft.
Renderer HMR cannot upgrade the main/preload file service: if the preview
lacks a byte version or `savePreview` is unavailable, show an explicit
restart-required read-only notice instead of silently displaying uneditable
code. The editor preserves BOM and CRLF, and the save operation preserves mode bits
and writes through symlink targets. Guards: `dock-folder-editor.test.ts`,
`FolderDockTab/__tests__/FolderDockTab.test.tsx`, and `file-save.test.ts`.

## Rules

1. **No new top-level drawer containers.** A new right-side preview
   surface is a new tab kind: add it to `RightDock/state/dock-store.ts` and
   render its view from the `RightDock` pane switch — the dock provides
   positioning, the tab strip, width drag + persistence, ESC, slide
   transitions and layering. Precedent: the terminal tab already works
   this way (`DockTerminalTab` in `dock-store.ts` + `TerminalDockTab.tsx`).
   Remaining candidates: diff views. Reference-style surfaces extend
   `ReferenceDrawer`.
2. **No hardcoded z-index for full-app surfaces.** Take a `--layer-*`
   token from the layering scale in `styles.css`. Stacking that stays
   inside one component (node bodies, menus anchored within a panel)
   keeps local values.
3. **Docks are non-modal; workspace settings are modal.** Backdrops only
   exist in the modal tier. App settings are a route, not a modal.

## Layering scale

Defined in `src/renderer/src/styles.css` (`:root`), low → high:

| Token | Value | Used by |
| --- | --- | --- |
| `--layer-canvas-chrome` | 500 | FloatingToolbar, ZoomIndicator |
| `--layer-canvas-chrome-raised` | 600 | toolbar flyouts (shape picker) |
| `--layer-status-pill` | 950 | MigrationSpinner |
| `--layer-fullscreen-node` | 1000 | fullscreened canvas node (`.canvas-transform`) |
| `--layer-fullscreen-chrome` | 1010 | fullscreen chip |
| `--layer-dock` | 1100 | RightDock (artifact / link previews) |
| `--layer-search` | 1500 | find-in-canvas bar |
| `--layer-note-popover` | 1550 | note slash / mention / selection bubble menus |
| `--layer-interaction-shield` | 1800 | drag shield over webviews |
| `--layer-modal` | 1900 | workspace settings drawer |
| `--layer-palette` | 2000 | command palette |
| `--layer-dialog` | 2050 | app-shell confirm dialogs |
| `--layer-toast` | 2100 | app-shell toasts |

Known stragglers not yet on the scale (anchored popovers, lower risk):
`NodeContextMenu` (1000) and various chat-internal overlays. Migrate them
opportunistically when touched.

## History

This structure came out of a 2026-06 container cleanup, in three steps:

1. Previously the artifact preview, link preview and chat panel were
   three unrelated containers, each with its own resize/ESC/animation/
   z-index code, and the artifact drawer (z 100) rendered *below* the
   floating toolbar (z 500). They were unified behind a single
   `RightDockPanel` shell with one-panel-at-a-time exclusivity.
2. The dock was then tabbed: exclusivity ("a new preview evicts the
   previous one") became "a new preview opens a tab"; `DockCoordinator`
   grew into `DockStore` (tab list + active pointer) and the per-panel
   shell became the single tabbed `RightDock` container.
3. Chat moved in as the pinned first tab (with the strip hidden while
   chat is alone), and the dock switched from pure overlay to reserving
   layout space on the canvas route — making the right region one
   container, symmetric with the left reference area.

## Renderer entry reference

- `src/renderer/src/app/App/index.tsx`: top-level renderer routes, shell, settings, and
  plugin route/nav integration.
- `/apps/<server>/<tool>` (`routeModel.ts`): the main-area view for OpenAI
  `global` MCP Apps, opened from the app rail. One keep-alive
  host (`modules/mcp-apps` `GlobalMcpAppsView`) holds every opened app and
  hides the inactive ones, so view and workspace switches never reload them.
  Facts and guards: `plugin-market.md` (Global MCP Apps).
- `src/renderer/src/modules/canvas/components/canvas/Canvas/`: canvas surface and interaction wiring.
- `src/renderer/src/app/shell/Workbench/`: mounted workspace state and chat
  portal ownership.
- `src/renderer/src/modules/dock/internal/RightDock/`: tabbed right dock for chat and
  previews (link, artifact, node-detail, canvas-preview, terminal tabs).
  Behavior: `harness/knowledge/dock-browser.md`.
