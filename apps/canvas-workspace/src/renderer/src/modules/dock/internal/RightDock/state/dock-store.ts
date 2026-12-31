import { DockFolderEditor } from './dock-folder-editor';
/** Framework-free state for the pinned chat plus preview/terminal tabs.
 * Owns activation, dedupe, workspace sessions, closing order, comparison pairing,
 * collapse retention, and chat unread policy. React binds with
 * `useSyncExternalStore` in modules/dock/internal/RightDock. */
import { CHAT_TAB_ID, canvasPreviewTabId, isTerminalTabId, mcpAppTabId, nodeDetailTabId, workerTabId } from '../../../../../shared/dock/dock-tab-ids';
import {
  closeTerminalCommit, newTerminalCommit, openTerminalCommit, openWorkerTerminalCommit,
  projectTerminalWorkspace, renameTerminalCommit, terminalWorkspaceFor, terminalCwdCommit,
  type TerminalCommit, type WorkerTerminalTabInput,
} from './dock-terminal-tabs';
import { DockLinkSessionStore, type DockLinkTab, type DockSessionPersistence } from '../links/dock-link-sessions';
import { DockTabArchive, type DockTabArchivePersistence, type DockTabArchiveReason } from '../links/dock-tab-archive';
import { DockTabCleanup } from '../tabs/dock-tab-cleanup';
import {
  getNavigateLinkPatch, getNewLinkPatch, getOpenLinkPatch, getReopenTabPatch,
  getSetFaviconPatch, getSetTitlePatch, getSyncLinkUrlPatch,
  type DockOpenLinkOptions,
} from '../links/dock-link-commands';
import { getTogglePinPatch, reorderTabs, updateTerminalAgentType, type DockTabDropPosition } from '../tabs/dock-tab-operations';
import { applyDockSplitState, getComparisonSurvivorId, getSplitViewToggle, getDockPaneSelection } from '../../../../../shared/dock/dock-split-state';
import { isDockChatVisible } from './dock-visibility';
import { mountedCanvasTabIds, openCanvasPreviewTab, sameWorkspaceSet } from './dock-canvas-tabs';
import { openSkillTab } from './dock-skill-tabs';
import { getCloseScheduledChatPatch, getOpenChatPatch, getOpenScheduledChatPatch, getRefreshScheduledChatPatch } from './dock-chat-state';
import { getToggleContentTabsPatch } from '../../../../../shared/dock/dock-content-tabs';
import { getOpenWorkspaceLinkMutation, getRetainedLinkTabMutation } from '../links/dock-retained-links';
import { getOpenArtifactPatch, getOpenMcpAppPatch, getOpenWorkerPatch } from './dock-mcp-app';
import { getKeepNodeDetailPatch, getOpenNodeDetailPatch } from './dock-node-detail';
import type { DockPreviewTab, DockState, DockTerminalPersistence, DockTerminalTab, DockTerminalWorkspaceState } from './dock-types';
import type { CanvasConfigScope, CanvasSkillEntry } from '../../../../../types';
export { CHAT_TAB_ID, LINK_TAB_ID, TERMINAL_TAB_ID, artifactTabId, canvasPreviewTabId, isTerminalTabId, linkTabId, mcpAppTabId, nodeDetailTabId, skillTabId, terminalTabId, workerTabId } from '../../../../../shared/dock/dock-tab-ids';
export type { DockLinkSession, DockLinkSessions, DockLinkTab, DockSessionPersistence } from '../links/dock-link-sessions';
export type { DockPreviewTab, DockState, DockTerminalTab, DockTerminalWorkspaceState, RetainedLinkWorkspace } from './dock-types';
export type { DockOpenLinkOptions } from '../links/dock-link-commands';
const DEFAULT_TERMINAL_WORKSPACE_ID = '__default__';
const INITIAL: DockState = {
  tabs: [],
  retainedLinkTabs: [],
  activeTabId: CHAT_TAB_ID,
  expanded: false,
  chatUnread: false,
  terminalTabsByWorkspace: {},
  activeTerminalWorkspaceId: DEFAULT_TERMINAL_WORKSPACE_ID,
  terminalTabs: [],
  activeTerminalTabId: undefined,
  nextTerminalOrdinal: 1,
  terminalOpen: false,
  mountedWorkspaceIds: new Set<string>(),
};
export class DockStore {
  readonly folderEditor = new DockFolderEditor();
  private state: DockState = INITIAL;
  private listeners = new Set<() => void>();
  private nextLinkOrdinal = 1;
  private allowMountedCanvasTabs = false;
  private readonly linkSessions: DockLinkSessionStore;
  /** Closed web tabs, kept across launches; reopen and the switcher read it. */
  readonly archive: DockTabArchive;
  readonly tabCleanup = new DockTabCleanup();

  constructor(
    sessionPersistence?: DockSessionPersistence,
    archivePersistence?: DockTabArchivePersistence,
    private readonly terminalPersistence?: DockTerminalPersistence,
  ) {
    this.state = { ...INITIAL, terminalTabsByWorkspace: terminalPersistence?.load() ?? {} };
    this.linkSessions = new DockLinkSessionStore(sessionPersistence);
    this.archive = new DockTabArchive(archivePersistence);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  getSnapshot = (): DockState => this.state;

  private commit(next: Partial<DockState>): void {
    const previous = this.state;
    this.state = applyDockSplitState(this.state, next);
    if (
      previous.tabs !== this.state.tabs
      || previous.activeTabId !== this.state.activeTabId
      || previous.expanded !== this.state.expanded
    ) this.persistActiveLinkSession();
    for (const listener of [...this.listeners]) listener();
    const opened = this.state.tabs.length > previous.tabs.length
      && this.state.activeTerminalWorkspaceId === previous.activeTerminalWorkspaceId;
    if (opened) this.tabCleanup.enforceCap(this.getTabActivity(), this.state, (id, reason) => this.close(id, reason));
  }

  private persistActiveLinkSession(): void {
    this.linkSessions.capture(this.state.activeTerminalWorkspaceId, this.state.tabs, this.state.activeTabId, this.state.expanded);
  }

  private commitTerminalWorkspace(
    workspaceId: string,
    workspace: DockTerminalWorkspaceState,
    next: Partial<DockState> = {},
  ): void {
    const terminalTabsByWorkspace = { ...this.state.terminalTabsByWorkspace };
    if (workspace.tabs.length > 0) {
      terminalTabsByWorkspace[workspaceId] = workspace;
    } else {
      delete terminalTabsByWorkspace[workspaceId];
    }
    const projection = workspaceId === this.state.activeTerminalWorkspaceId
      ? projectTerminalWorkspace(terminalTabsByWorkspace, workspaceId)
      : {};
    this.commit({ terminalTabsByWorkspace, ...projection, ...next });
    this.terminalPersistence?.save(terminalTabsByWorkspace);
  }

  openFolder(folderPath: string): void {
    const scope = this.state.activeTerminalWorkspaceId;
    const currentFolder = this.state.tabs.find(tab => tab.kind === 'folder');
    if (currentFolder?.kind === 'folder' && currentFolder.folderPath !== folderPath
      && !this.folderEditor.allow(scope, () => { if (this.state.activeTerminalWorkspaceId === scope) this.openFolder(folderPath); })) return;
    const id = 'folder';
    const title = folderPath.split(/[\\/]/).filter(Boolean).pop() || folderPath;
    const existing = this.state.tabs.find(tab => tab.kind === 'folder');
    const tab: DockPreviewTab = existing?.kind === 'folder' && existing.folderPath === folderPath
      ? { ...existing, id } : { id, kind: 'folder', title, folderPath };
    const index = this.state.tabs.findIndex(tab => tab.kind === 'folder');
    const tabs: DockPreviewTab[] = this.state.tabs.filter(tab => tab.kind !== 'folder');
    tabs.splice(index < 0 ? tabs.length : index, 0, tab);
    this.commit({ tabs, activeTabId: id, expanded: true });
  }

  selectFolderFile(id: string, selectedPath?: string): void {
    const tab = this.state.tabs.find(tab => tab.id === id);
    if (tab?.kind === 'folder' && tab.selectedPath === selectedPath) return;
    const scope = this.state.activeTerminalWorkspaceId;
    if (!this.folderEditor.allow(scope, () => { if (this.state.activeTerminalWorkspaceId === scope) this.selectFolderFile(id, selectedPath); })) return;
    this.folderEditor.discard(scope);
    this.commit({ tabs: this.state.tabs.map(tab => tab.id === id && tab.kind === 'folder'
      ? { ...tab, selectedPath } : tab) });
  }

  openArtifact(workspaceId: string, artifactId: string): void {
    this.commit(getOpenArtifactPatch(this.state, workspaceId, artifactId));
  }

  openMcpApp(instanceId: string, title: string): void { this.commit(getOpenMcpAppPatch(this.state, instanceId, title)); }
  closeMcpApp(instanceId: string): void {
    this.linkSessions.removePreview(mcpAppTabId(instanceId));
    this.close(mcpAppTabId(instanceId));
  }
  openWorker(dispatchId: string, title: string, agentType?: string): void {
    this.commit(getOpenWorkerPatch(this.state, dispatchId, title, agentType));
  }
  closeWorker(dispatchId: string): void {
    this.linkSessions.removePreview(workerTabId(dispatchId));
    this.close(workerTabId(dispatchId));
  }
  openNodeDetail(workspaceId: string, nodeId: string, title: string, preview?: boolean): void {
    this.commit(getOpenNodeDetailPatch(this.state, workspaceId, nodeId, title, preview));
  }

  keepNodeDetail(id: string): void {
    const next = getKeepNodeDetailPatch(this.state, id);
    if (next) this.commit(next);
  }

  /** A node's full page and its dock preview are mutually exclusive. Remove
   * the duplicate preview, but only yield the dock width when that preview was
   * the active surface — an unrelated active tab remains visible. */
  enterNodePage(workspaceId: string, nodeId: string): void {
    const id = nodeDetailTabId(workspaceId, nodeId);
    this.linkSessions.removePreview(id);
    const promotedActivePreview = this.state.expanded && this.state.activeTabId === id;
    this.close(id);
    if (promotedActivePreview) this.collapse();
  }

  openSkill(scope: CanvasConfigScope, skill: CanvasSkillEntry): void {
    this.commit({
      ...openSkillTab(this.state.tabs, scope, skill),
      expanded: true,
    });
  }

  /** Open or focus a canvas tab (deduped by workspace). Refused while live in
   *  the main Workbench unless the host route borrows live canvases via Portal. */
  openCanvasPreview(workspaceId: string, title: string): boolean {
    if (!this.allowMountedCanvasTabs && this.state.mountedWorkspaceIds.has(workspaceId)) return false;
    this.commit(openCanvasPreviewTab(this.state.tabs, workspaceId, title));
    return true;
  }

  /** Publish workspaces mounted by the main Workbench. Closes conflicting
   *  canvas tabs when the host route does not borrow live canvases via Portal. */
  setMountedWorkspaces(ids: Iterable<string>): void {
    const next = new Set(ids);
    if (sameWorkspaceSet(next, this.state.mountedWorkspaceIds)) return;
    if (!this.allowMountedCanvasTabs) this.evictMountedCanvasPreviews(next);
    this.commit({ mountedWorkspaceIds: next });
    if (!this.allowMountedCanvasTabs) {
      for (const id of mountedCanvasTabIds(this.state.tabs, next)) this.close(id);
    }
  }

  /** Route-derived policy: true on /chat where live canvases portal into the dock. */
  setAllowMountedCanvasTabs(allowed: boolean): void {
    if (this.allowMountedCanvasTabs === allowed) return;
    this.allowMountedCanvasTabs = allowed;
    if (!allowed) {
      this.evictMountedCanvasPreviews(this.state.mountedWorkspaceIds);
      for (const id of mountedCanvasTabIds(this.state.tabs, this.state.mountedWorkspaceIds)) this.close(id);
    }
  }

  private evictMountedCanvasPreviews(ids: ReadonlySet<string>): void {
    for (const id of ids) this.linkSessions.removePreview(canvasPreviewTabId(id));
  }

  /** Whether a canvas tab may be opened without violating one-writer. */
  canPreviewCanvas(workspaceId: string): boolean {
    return this.allowMountedCanvasTabs || !this.state.mountedWorkspaceIds.has(workspaceId);
  }

  /** Open a URL as a web tab; see `dock-link-commands.ts` for the rules. */
  openLink(url: string, options: DockOpenLinkOptions = {}): void {
    const next = getOpenLinkPatch(this.state, url, options);
    if (!next) return;
    this.commit(next);
  }

  /** Open a link on behalf of a specific workspace's mounted browser guest.
   *  A retained page can finish an async window.open after the user switches
   *  canvases; that tab belongs beside its opener, never in the workspace now
   *  on screen. Retained opens are always background so they cannot steal the
   *  current workspace's focus. */
  openLinkInWorkspace(
    workspaceId: string,
    url: string,
    options: DockOpenLinkOptions = {},
  ): void {
    if (workspaceId === this.state.activeTerminalWorkspaceId) {
      this.openLink(url, options);
      return;
    }
    const next = getOpenWorkspaceLinkMutation(
      this.state, workspaceId, url, options, this.linkSessions.get(workspaceId),
    );
    if (!next) return;
    if (next.retainedLinkTabs) this.commit({ retainedLinkTabs: next.retainedLinkTabs });
    this.linkSessions.capture(workspaceId, next.session.tabs, next.session.activeTabId ?? '', undefined, false);
  }

  /** Create an empty browser tab. */
  newLink(title = 'New tab'): void {
    this.commit(getNewLinkPatch(this.state, title, this.nextLinkOrdinal));
    this.nextLinkOrdinal += 1;
  }

  navigateLink(id: string, url: string): void {
    const next = getNavigateLinkPatch(this.state, id, url);
    if (!next) return;
    this.commit(next);
  }

  /** Mirror a guest URL without overwriting its resolved page title. */
  syncLinkUrl(id: string, url: string): void {
    const next = getSyncLinkUrlPatch(this.state, id, url);
    if (!next) return;
    this.commit(next);
  }

  /** Switch to an existing tab (chat, workspace terminal, or preview). Viewing chat clears unread. */
  activate(id: string): boolean {
    const activatingTerminal = this.state.terminalTabs.some((tab) => tab.id === id);
    if (
      id !== CHAT_TAB_ID
      && !activatingTerminal
      && !this.state.tabs.some((tab) => tab.id === id)
    ) {
      return false;
    }
    if (this.state.expanded && this.state.activeTabId === id && (id !== CHAT_TAB_ID || !this.state.chatUnread)) {
      return true;
    }
    if (activatingTerminal) {
      const workspaceId = this.state.activeTerminalWorkspaceId;
      this.commitTerminalWorkspace(workspaceId, { ...this.terminalWorkspace(workspaceId), activeTabId: id }, {
        expanded: true,
        activeTabId: id,
      });
      return true;
    }
    this.commit({
      expanded: true,
      activeTabId: id,
      ...(id === CHAT_TAB_ID ? { chatUnread: false } : {}),
    });
    return true;
  }

  /** Compare with Pulse AI on the right; normal activation updates the focused pane. */
  toggleSplitView(): void { const next = getSplitViewToggle(this.state); if (next) this.commit(next); }

  placeTab(id: string, side: 'left' | 'right'): void {
    const next = getDockPaneSelection(this.state, id, side); if (next) { this.activate(id); this.commit(next); }
  }

  openChat(): void { const next = getOpenChatPatch(this.state); if (next) this.commit(next); }

  /** Open Pulse AI on a scheduled task's dedicated chat scope. */
  openScheduledChat(taskId: string, sessionId?: string): void { const next = getOpenScheduledChatPatch(this.state, taskId, sessionId); if (next) this.commit(next); }

  /** Return the chat tab to the page's own chat. */
  closeScheduledChat(): void { const next = getCloseScheduledChatPatch(this.state); if (next) this.commit(next); }

  /** Reload the visible task conversation after its background run persists. */
  refreshScheduledChat(taskId: string): void { const next = getRefreshScheduledChatPatch(this.state, taskId); if (next) this.commit(next); }

  /** Full-page-chat control: show/hide the dock's content tabs. That route
   *  hides the pinned chat tab, so `toggleChat` cannot serve it. */
  toggleContentTabs(): void { const next = getToggleContentTabsPatch(this.state); if (next) this.commit(next); }

  /** Toolbar chat button: collapse when already looking at chat, else show chat. */
  toggleChat(): void {
    if (this.state.expanded && this.state.activeTabId === CHAT_TAB_ID) {
      this.collapse();
      return;
    }
    this.openChat();
  }

  setActiveWorkspace(workspaceId: string): void {
    if (!workspaceId || workspaceId === this.state.activeTerminalWorkspaceId) return;
    this.commit(this.linkSessions.switchWorkspace(this.state, workspaceId, this.allowMountedCanvasTabs));
    this.tabCleanup.firstVisit(workspaceId, this.getTabActivity(), this.state, Date.now(), (id, reason) => this.close(id, reason));
  }

  /** When each tab of this workspace was last active (epoch ms by tab id). */
  getTabActivity(): Record<string, number> { return this.linkSessions.getTabActivity(this.state.activeTerminalWorkspaceId); }

  togglePin(id: string): void { const next = getTogglePinPatch(this.state.tabs, id); if (next) this.commit(next); }

  /**
   * A hidden (retained) tab's guest reported a navigation, title or icon.
   *
   * Not bookkeeping for its own sake: the stored URL is what the tab is
   * restored to on the way back, and `useEmbeddedBrowser` treats a stored URL
   * that differs from the live guest as a navigation COMMAND — so letting the
   * two drift would yank a background-navigated page back to where it was.
   */
  updateRetainedLinkTab(
    workspaceId: string,
    tabId: string,
    patch: Partial<Pick<DockLinkTab, 'url' | 'title' | 'faviconUrl'>>,
  ): void {
    const next = getRetainedLinkTabMutation(
      this.state.retainedLinkTabs,
      workspaceId,
      tabId,
      patch,
    );
    if (!next) return;
    this.commit({ retainedLinkTabs: next.retainedLinkTabs });
    // Write through, or a restart would restore the pre-switch URL.
    this.linkSessions.capture(workspaceId, next.session.tabs, next.session.activeTabId ?? '', undefined, false);
  }

  private applyTerminalCommit(commit: TerminalCommit | null, workspaceId: string): void {
    if (!commit) return;
    this.commitTerminalWorkspace(workspaceId, commit.workspace, commit.patch);
  }

  private terminalWorkspace(workspaceId: string): DockTerminalWorkspaceState {
    return terminalWorkspaceFor(this.state.terminalTabsByWorkspace, workspaceId);
  }

  openTerminal(worker?: WorkerTerminalTabInput): void {
    const workspaceId = this.state.activeTerminalWorkspaceId;
    const ws = this.terminalWorkspace(workspaceId);
    this.applyTerminalCommit(
      worker ? openWorkerTerminalCommit(this.state, ws, worker) : openTerminalCommit(this.state, ws),
      workspaceId,
    );
  }

  newTerminal(): void {
    const workspaceId = this.state.activeTerminalWorkspaceId;
    this.applyTerminalCommit(newTerminalCommit(this.terminalWorkspace(workspaceId)), workspaceId);
  }

  toggleTerminal(): void {
    if (this.state.expanded && this.state.terminalTabs.some((tab) => tab.id === this.state.activeTabId)) {
      this.collapse();
      return;
    }
    this.openTerminal();
  }

  closeTerminal(id = this.state.activeTerminalTabId): void {
    if (!id) return;
    const workspaceId = this.state.activeTerminalWorkspaceId;
    this.applyTerminalCommit(closeTerminalCommit(this.state, this.terminalWorkspace(workspaceId), id), workspaceId);
  }

  renameTerminal(id: string, title: string): void {
    const workspaceId = this.state.activeTerminalWorkspaceId;
    this.applyTerminalCommit(renameTerminalCommit(this.terminalWorkspace(workspaceId), id, title), workspaceId);
  }

  setTerminalAgentType(id: string, agentType?: string, workspaceId = this.state.activeTerminalWorkspaceId): void {
    const next = updateTerminalAgentType(this.terminalWorkspace(workspaceId), id, agentType);
    if (next) this.commitTerminalWorkspace(workspaceId, next);
  }

  setTerminalCwd(id: string, cwd: string, workspaceId = this.state.activeTerminalWorkspaceId): void {
    this.applyTerminalCommit(terminalCwdCommit(this.terminalWorkspace(workspaceId), id, cwd), workspaceId);
  }

  reorderTab(sourceId: string, targetId: string, position: DockTabDropPosition): void {
    const previewTabs = reorderTabs(this.state.tabs, sourceId, targetId, position);
    if (previewTabs) {
      this.commit({ tabs: previewTabs });
      return;
    }
    const workspaceId = this.state.activeTerminalWorkspaceId;
    const workspace = terminalWorkspaceFor(this.state.terminalTabsByWorkspace, workspaceId);
    const terminalTabs = reorderTabs(workspace.tabs, sourceId, targetId, position);
    if (!terminalTabs) return;
    this.commitTerminalWorkspace(workspaceId, { ...workspace, tabs: terminalTabs });
  }

  /** Hide the dock; all tabs (and the active pointer) survive. */
  collapse(): void {
    if (!this.state.expanded) return;
    this.commit({ expanded: false });
  }

  /** Live label update (artifact loaded, webview resolved a page title). */
  setTitle(id: string, title: string): void {
    const next = getSetTitlePatch(this.state, id, title);
    if (!next) return;
    this.commit(next);
  }

  /** Live favicon update once a link's webview reports the page icon. */
  setFavicon(id: string, faviconUrl: string): void {
    const next = getSetFaviconPatch(this.state, id, faviconUrl);
    if (!next) return;
    this.commit(next);
  }

  close(id: string, reason: DockTabArchiveReason = 'manual'): void {
    const scope = this.state.activeTerminalWorkspaceId;
    if (id === 'folder' && !this.folderEditor.allow(scope, () => { if (this.state.activeTerminalWorkspaceId === scope) this.close(id); })) return;
    if (id === 'folder') this.folderEditor.discard(scope);
    const index = this.state.tabs.findIndex((tab) => tab.id === id);
    if (index === -1) return;
    const comparisonSurvivorId = getComparisonSurvivorId(this.state, id);
    const closed = this.state.tabs[index];
    // A web tab carries browsing state (history, scroll, sign-in); closing one
    // is the only destructive tab action, so archive it. A blank tab has nothing to keep.
    if (closed.kind === 'link' && closed.url) {
      this.archive.push({ tab: closed, index, workspaceId: scope, closedAt: Date.now(), reason });
    }
    const tabs = this.state.tabs.filter((tab) => tab.id !== id);
    let activeTabId = this.state.activeTabId;
    let chatUnread = this.state.chatUnread;
    if (activeTabId === id) {
      activeTabId = comparisonSurvivorId
        ?? (tabs.length === 0 ? CHAT_TAB_ID : tabs[Math.min(index, tabs.length - 1)].id);
      if (activeTabId === CHAT_TAB_ID) chatUnread = false;
    }
    this.commit({
      tabs,
      activeTabId,
      chatUnread,
      ...(this.state.splitTabIds?.includes(id) ? { splitTabIds: undefined } : {}),
    });
  }

  /** Whether `reopenClosedTab` has anything to restore in this workspace. */
  canReopenClosedTab(): boolean {
    return this.archive.has(this.state.activeTerminalWorkspaceId);
  }

  /** Archived tabs of this workspace, newest first. */
  getClosedTabs(): DockLinkTab[] { return this.archive.list(this.state.activeTerminalWorkspaceId).map(entry => entry.tab); }

  reopenClosedTab(offset = 0): void {
    const entry = this.archive.pop(this.state.activeTerminalWorkspaceId, offset);
    if (entry) this.commit(getReopenTabPatch(this.state.tabs, entry));
  }

  /** A chat turn finished while chat wasn't the visible tab → unread dot. */
  notifyChatActivity(): void {
    if (isDockChatVisible(this.state)) return;
    if (this.state.chatUnread) return;
    this.commit({ chatUnread: true });
  }
}
