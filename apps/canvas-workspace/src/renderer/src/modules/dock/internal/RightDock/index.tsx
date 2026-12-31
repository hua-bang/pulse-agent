import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useDragResize } from '../../../../components/ui';
import { useI18n } from '../../../../i18n';
import { formatShortcutId } from '../../../../shortcuts/registry';
import { CHAT_TAB_ID } from './state/dock-store';
import { MobileWorkerTerminal, useDockContext, useRightDockState } from './context';
import type { RightDockProps } from './state/dock-types';
import { useConsumePendingLinks } from '../../../../platform/browser/useConsumePendingLinks';
import { useDockLinkOpens } from './links/useDockLinkOpens';
import { useDockAgentBridge } from './useDockAgentBridge';
import { useChatPageDockEntry } from './useChatPageDockEntry';
import { useDockSplitView } from './useDockSplitView';
import {
  clampDockWidth,
  DOCK_DEFAULT_WIDTH,
  DOCK_MIN_WIDTH,
  resolveDockMaxWidth,
  resolveTabWidth,
} from './state/dock-width';
import { useDockTabDrag } from './tabs/useDockTabDrag';
import {
  cancelDockPageFocusRequestUnless,
  cancelDockPageFocusRequest,
  FOCUS_OUTSIDE_DOCK_EVENT,
  focusActiveDockTarget,
} from './links/dock-browser-commands';
import { useDockExternalFocus } from './useDockExternalFocus';
import { getDockTabSwitcherItems } from './tabs/dock-tab-items';
import { DockPanes } from './DockPanes';
import { getRenderableComparisonPair } from '../../../../shared/dock/dock-split-state';
import { getDockTabVisualState } from './tabs/dock-tab-visual-state';
import {
  getRovingDockTabId,
  handleDockResizeKeyDown,
} from './tabs/dock-accessibility';
import { useDockReadingLayout } from './reading/useDockReadingLayout';
import './reading/dock-reading.css';
import './index.css';
import './content/terminal-tab.css';

export { CHAT_TAB_ID, TERMINAL_TAB_ID, isTerminalTabId, type DockTerminalTab, type DockTerminalWorkspaceState } from './state/dock-store';
export {
  RightDockProvider,
  useRightDock,
  useRightDockChatHost,
  useRightDockState,
  useRightDockTerminalHost,
} from './context';
export { isDockChatVisible, isDockTerminalVisible } from './state/dock-visibility';
export {
  isCanvasTabEditingAllowed,
  isDockChatTabEnabled,
  isGlobalChatLauncherVisible,
} from '../../../../shared/dock/dock-chat-availability';
export { useChatDockWorkspace } from './useChatDockWorkspace';

const WIDTH_STORAGE_KEY = 'canvas-workspace:right-dock-width';
const RESIZING_CLASS = 'right-dock-resizing';
const DockTabStrip = lazy(() => import('./tabs/DockTabStrip').then(m => ({ default: m.DockTabStrip })));
const DockReadingControls = lazy(() => import('./reading/DockReadingControls').then(m => ({ default: m.DockReadingControls })));
const DockKeyboardController = lazy(() => import('./DockKeyboardController').then((m) => ({ default: m.DockKeyboardController })));
const TabContextMenu = lazy(() => import('./tabs/TabContextMenu').then((m) => ({ default: m.TabContextMenu })));
function readStoredWidth(): number | null {
  if (typeof window === 'undefined') return null;
  try {
    const stored = window.localStorage.getItem(WIDTH_STORAGE_KEY);
    if (!stored) return null;
    const parsed = Number(stored);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readViewportWidth(): number {
  return typeof window === 'undefined' ? 0 : window.innerWidth;
}

function persistWidth(value: number): void {
  try {
    window.localStorage.setItem(WIDTH_STORAGE_KEY, String(value));
  } catch {
    /* localStorage may be unavailable; preference simply won't persist. */
  }
}

export const RightDock = ({
  activeWorkspaceId,
  activeIdReady,
  chatTabEnabled,
  reserveSpace,
  capWidth,
  canvasTabEditingAllowed = false,
  onCanvasNodesChange,
  onCanvasSelectionChange,
  pageMinAppWidth,
  readingLeftInset = 0,
  hostView = 'canvas',
  hidden = false,
  workspaces,
  onOpenNodePage,
  onActivateWorkspace,
  onOpenFullCanvas,
}: RightDockProps) => {
  const { store, setChatHost, setTerminalHost, setMcpAppHost, setWorkerHost, setHostView, setCanvasHost, pinUrlReference,
    addDomSelectionToChat, submitDomReviewComments, addTabToChat, startSkillChat } = useDockContext();
  const state = useRightDockState();
  const { t } = useI18n();

  const [mobileWorkerTarget, setMobileWorkerTarget] = useState<
    import('../../../../shared/workerTerminalEvents').WorkerTerminalTarget | null
  >(null);
  const [mobileWorkerSessions, setMobileWorkerSessions] = useState<
    import('../../../../shared/workerTerminalEvents').WorkerTerminalTarget[]
  >([]);

  useEffect(() => {
    let active = true;
    let dispose: (() => void) | undefined;
    void import('../../../../shared/workerTerminalEvents').then(
      ({ canOpenWorkerTerminal, isMobileH5Viewport, onOpenWorkerTerminal }) => {
        if (!active) return;
        dispose = onOpenWorkerTerminal((target) => {
          if (!canOpenWorkerTerminal()) return;
          if (isMobileH5Viewport()) {
            setMobileWorkerTarget(target);
            setMobileWorkerSessions((prev) => {
              const exists = prev.some((item) => item.ptySessionId === target.ptySessionId);
              if (exists) {
                return prev.map((item) =>
                  item.ptySessionId === target.ptySessionId ? target : item,
                );
              }
              return [target, ...prev].slice(0, 12);
            });
            return;
          }
          store.openTerminal(target);
        });
      },
    );
    return () => {
      active = false;
      dispose?.();
    };
  }, [store]);

  useLayoutEffect(() => {
    setHostView(hidden ? undefined : hostView);
    return () => setHostView(undefined);
  }, [hidden, hostView, setHostView]);

  useLayoutEffect(() => {
    store.setAllowMountedCanvasTabs(canvasTabEditingAllowed);
    store.setActiveWorkspace(activeWorkspaceId);
    if (hostView !== 'chat') {
      setMobileWorkerTarget((prev) =>
        prev?.workspaceId &&
        prev.workspaceId !== activeWorkspaceId &&
        prev.workspaceId !== '__global_chat__'
          ? null
          : prev,
      );
      setMobileWorkerSessions((prev) =>
        prev.filter(
          (item) =>
            !item.workspaceId ||
            item.workspaceId === activeWorkspaceId ||
            item.workspaceId === '__global_chat__',
        ),
      );
    }
    // Expansion and tabs are workspace-scoped. Sliding the dock in or out
    // while the canvas behind it swaps instantly reads as a jolt, so the first
    // frame of a workspace paints with the dock transitions off, reusing the
    // drag-resize class; the second frame re-enables them for user open/close.
    // A route change does the same: the page swaps at once, so the dock, the
    // reserved margin and the sidebar panel land instead of sliding.
    const { classList } = document.documentElement;
    classList.add(RESIZING_CLASS);
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => classList.remove(RESIZING_CLASS));
    });
    return () => {
      cancelAnimationFrame(frame);
      classList.remove(RESIZING_CLASS);
    };
  }, [activeWorkspaceId, canvasTabEditingAllowed, hostView, store]);
  useChatPageDockEntry(store, hostView === 'chat' && !hidden, activeWorkspaceId);

  const activateKnownWorkspace = useCallback((workspaceId: string): boolean => {
    if (!onActivateWorkspace || !workspaces.some(workspace => workspace.id === workspaceId)) return false;
    return onActivateWorkspace(workspaceId) !== false;
  }, [onActivateWorkspace, workspaces]);

  useDockLinkOpens(store);
  useDockAgentBridge(store, state, activeWorkspaceId, activateKnownWorkspace);

  // Drain cold-start URLs only after the real active id resolves; see the hook.
  useConsumePendingLinks((url) => store.openLink(url), activeIdReady);

  useEffect(() => {
    if (chatTabEnabled) return;
    // The layout effect may already have switched scopes; inspect that live state.
    let current = store.getSnapshot();
    if (current.splitTabIds?.includes(CHAT_TAB_ID)) {
      store.toggleSplitView();
      current = store.getSnapshot();
    }
    if (current.activeTabId === CHAT_TAB_ID && current.tabs.length > 0) {
      store.activate(current.tabs[0].id);
      if (!current.expanded) store.collapse();
      return;
    }
    if (current.activeTabId === CHAT_TAB_ID) {
      store.collapse();
    }
  }, [chatTabEnabled, state.activeTabId, state.expanded, state.splitTabIds, state.tabs, store]);

  const hasPreviews = state.tabs.length > 0;
  const terminalTabsVisible = state.terminalTabs.length > 0;
  const terminalHostMounted = Object.values(state.terminalTabsByWorkspace).some((workspace) => workspace.tabs.length > 0);
  const tabStripVisible = !hidden && (chatTabEnabled || hasPreviews || terminalTabsVisible);
  const visible = !hidden && state.expanded && (chatTabEnabled || hasPreviews || terminalTabsVisible);
  const stripMounted = useRef(false);
  if (visible) stripMounted.current = true;
  // While the chat tab is unavailable a transient 'chat' active pointer
  // (route guard hasn't run yet) should highlight nothing.
  const activePaneId = !chatTabEnabled && state.activeTabId === CHAT_TAB_ID
    ? null
    : state.activeTabId;
  const splitTabIds = getRenderableComparisonPair(state, chatTabEnabled);
  const splitViewActive = Boolean(splitTabIds);
  const chatVisual = getDockTabVisualState(CHAT_TAB_ID, activePaneId, splitTabIds);
  const allTabItems = useMemo(() => getDockTabSwitcherItems(state, {
    chatTabEnabled,
    chatTitle: t('rightDock.chat'),
    terminalTitle: t('workspaceTerminal.title'),
  }), [chatTabEnabled, state.tabs, state.terminalTabs, t]);
  const orderedTabIds = allTabItems.map((tab) => tab.id);
  const rovingTabId = getRovingDockTabId(orderedTabIds, activePaneId);
  // Two layers on purpose: `chosenWidth` is what the user dragged (persisted),
  // `width` is what this route renders. Switching canvas → page must not
  // rewrite the preference, or a wide canvas dock would be silently lost the
  // first time the user visits the AI Chat page.
  const [chosenWidth, setChosenWidth] = useState<number>(
    () => Math.max(DOCK_MIN_WIDTH, readStoredWidth() ?? DOCK_DEFAULT_WIDTH),
  );
  const [viewportWidth, setViewportWidth] = useState<number>(readViewportWidth);
  const maxWidth = resolveDockMaxWidth(viewportWidth, capWidth, pageMinAppWidth);
  const sideWidth = clampDockWidth(chosenWidth, viewportWidth, capWidth, pageMinAppWidth);
  const reading = useDockReadingLayout({
    scope: `${hostView}:${state.activeTerminalWorkspaceId}`, visible, split: splitViewActive,
    availableWidth: viewportWidth - readingLeftInset, sideWidth,
    hasContent: hasPreviews || terminalTabsVisible,
  });
  const width = reading.width;
  const tabWidth = resolveTabWidth(orderedTabIds.length, width);
  const splitView = useDockSplitView({
    chatPane: splitTabIds?.[0] === CHAT_TAB_ID ? 'left' : splitTabIds?.[1] === CHAT_TAB_ID ? 'right' : undefined,
    dockWidth: width,
  });

  const tabDrag = useDockTabDrag(store);


  useEffect(() => {
    const onResize = () => setViewportWidth(readViewportWidth());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    // Reflow is a per-route policy (`reserveSpace`), NOT a function of the
    // chat tab: a route without one (the full-page chats) still shows link and
    // artifact tabs here, and gating the inset on `chatTabEnabled` let that
    // dock overlay — and cover — the page it was opened beside.
    const inset = visible && reserveSpace ? `${sideWidth}px` : '0px';
    document.documentElement.style.setProperty('--right-dock-inset', inset);
    return () => {
      document.documentElement.style.setProperty('--right-dock-inset', '0px');
    };
  }, [visible, reserveSpace, sideWidth]);

  const dockRef = useRef<HTMLElement>(null);
  const [tabMenu, setTabMenu] = useState<{ tabId: string; x: number; y: number } | null>(null);
  const tabMenuTab = tabMenu ? state.tabs.find((tab) => tab.id === tabMenu.tabId) : undefined;
  const focusActiveTarget = useCallback(() => focusActiveDockTarget(store), [store]);
  useDockExternalFocus(
    dockRef,
    `${t('canvas.toolbar.toggleChat')} (${formatShortcutId('canvas.toggleChatPanel')})`,
  );
  const collapseFromUser = useCallback(() => {
    store.collapse();
    focusActiveDockTarget(store);
  }, [store]);
  const activateFromUser = useCallback((tabId: string) => {
    store.activate(tabId);
    focusActiveDockTarget(store);
  }, [store]);
  const closeFromUser = useCallback((tabId: string) => {
    store.close(tabId);
    focusActiveDockTarget(store);
  }, [store]);
  useEffect(() => {
    const activeLink = state.tabs.find(
      (tab) => tab.id === activePaneId && tab.kind === 'link',
    );
    cancelDockPageFocusRequestUnless(visible && activeLink ? {
      workspaceId: state.activeTerminalWorkspaceId,
      tabId: activeLink.id,
    } : null);
  }, [activePaneId, state.activeTerminalWorkspaceId, state.tabs, visible]);

  // Drag the left edge to resize (shared useDragResize hook). The handle sits
  // on the LEFT edge of the right-anchored dock, so dragging left grows it
  // (invert). The resizing class disables the width/margin transitions so the
  // canvas tracks the handle without rubber-banding; the hook owns the body
  // cursor + selection lock and the move/up listeners.
  const resize = useDragResize({
    axis: 'x',
    value: width,
    min: DOCK_MIN_WIDTH,
    max: maxWidth,
    invert: true,
    onChange: setChosenWidth,
    onDragStart: () => document.documentElement.classList.add(RESIZING_CLASS),
    onDragEnd: (finalWidth) => {
      document.documentElement.classList.remove(RESIZING_CLASS);
      persistWidth(finalWidth);
    },
  });
  return (
    <aside
      ref={dockRef}
      className="right-dock"
      data-expanded={visible}
      data-reading={reading.expanded}
      role="complementary"
      aria-label={t('rightDock.ariaLabel')}
      style={{ width }}
    >
      {visible && (
        <Suspense fallback={null}>
          <DockKeyboardController
            store={store}
            visible={visible}
            newTabTitle={t('rightDock.newTabTitle')}
            dockRef={dockRef}
            orderedTabIds={orderedTabIds}
            onCollapse={collapseFromUser}
          />
        </Suspense>
      )}
      {!reading.expanded && <div
        className="right-dock__resize-handle"
        onMouseDown={resize.onMouseDown}
        onDoubleClick={() => {
          setChosenWidth(DOCK_DEFAULT_WIDTH);
          persistWidth(DOCK_DEFAULT_WIDTH);
        }}
        onKeyDown={(event) => handleDockResizeKeyDown(event, {
          value: width,
          min: DOCK_MIN_WIDTH,
          max: maxWidth,
          onChange: (nextWidth) => {
            setChosenWidth(nextWidth);
            persistWidth(nextWidth);
          },
        })}
        tabIndex={0}
        role="separator"
        aria-orientation="vertical"
        aria-label={t('rightDock.resizePanel')}
        aria-valuemin={DOCK_MIN_WIDTH}
        aria-valuemax={maxWidth}
        aria-valuenow={width}
      />}
      {stripMounted.current && <Suspense fallback={null}><DockTabStrip
        store={store}
        state={state}
        activePaneId={activePaneId}
        splitTabIds={splitTabIds}
        chatTabEnabled={chatTabEnabled}
        visible={visible}
        tabStripVisible={tabStripVisible}
        tabWidth={tabWidth}
        orderedTabIds={orderedTabIds}
        rovingTabId={rovingTabId}
        chatVisual={chatVisual}
        allTabItems={allTabItems}
        terminalTabsVisible={terminalTabsVisible}
        dockWidth={width}
        tabDrag={tabDrag}
        workspaces={workspaces}
        activeWorkspaceId={activeWorkspaceId}
        allowMountedCanvasTabs={canvasTabEditingAllowed}
        activateFromUser={activateFromUser}
        closeFromUser={closeFromUser}
        setTabMenu={setTabMenu}
        collapseFromUser={collapseFromUser}
        readingControls={visible && <Suspense fallback={null}><DockReadingControls store={store} expanded={reading.expanded}
        chatTabEnabled={chatTabEnabled} hasContent={hasPreviews || terminalTabsVisible}
        returnLabel={t(hostView === 'canvas' ? 'rightDock.returnCanvas' : !chatTabEnabled ? 'rightDock.returnChat' : 'rightDock.returnLayout')}
        onExpand={() => reading.setMode('reading')}
        onReturn={() => {
          if (splitViewActive) store.toggleSplitView();
          reading.setMode('side');
          cancelDockPageFocusRequest();
          window.dispatchEvent(new Event(FOCUS_OUTSIDE_DOCK_EVENT));
        }}
        /></Suspense>}
      /></Suspense>}
      <DockPanes
        store={store}
        state={state}
        activePaneId={activePaneId}
        dockVisible={visible}
        splitTabIds={splitTabIds}
        chatTabEnabled={chatTabEnabled}
        canvasTabEditingAllowed={canvasTabEditingAllowed}
        onCanvasNodesChange={onCanvasNodesChange}
        onCanvasSelectionChange={onCanvasSelectionChange}
        splitContentWidth={splitView.contentWidth}
        splitDividerWidth={splitView.dividerWidth}
        splitMinContentWidth={splitView.minContentWidth}
        splitMaxContentWidth={splitView.maxContentWidth}
        onDividerMouseDown={splitView.onDividerMouseDown}
        onDividerKeyDown={splitView.onDividerKeyDown}
        setChatHost={setChatHost}
        setTerminalHost={setTerminalHost}
        setMcpAppHost={setMcpAppHost}
        setWorkerHost={setWorkerHost}
        setCanvasHost={setCanvasHost}
        terminalHostMounted={terminalHostMounted}
        activeWorkspaceId={activeWorkspaceId}
        workspaces={workspaces}
        onOpenNodePage={onOpenNodePage}
        onOpenFullCanvas={onOpenFullCanvas}
        pinUrlReference={pinUrlReference}
        onAddDomSelectionToChat={addDomSelectionToChat}
        onSubmitDomReviewComments={submitDomReviewComments}
        onAddTabToChat={addTabToChat}
        onStartSkillChat={startSkillChat}
        onCloseTab={closeFromUser}
      />
      {tabMenu && tabMenuTab && (
        <Suspense fallback={null}>
          <TabContextMenu
            tab={tabMenuTab}
            tabs={state.tabs}
            store={store}
            x={tabMenu.x}
            y={tabMenu.y}
            onClose={() => setTabMenu(null)}
            onActionComplete={focusActiveTarget}
          />
        </Suspense>
      )}
      {mobileWorkerTarget && (
        <Suspense fallback={null}>
          <MobileWorkerTerminal
            target={mobileWorkerTarget}
            sessions={mobileWorkerSessions}
            onSelectSession={setMobileWorkerTarget}
            onSessionExit={(sessionId) => {
              setMobileWorkerSessions((prev) =>
                prev.filter((item) => item.ptySessionId !== sessionId),
              );
            }}
            onClose={() => setMobileWorkerTarget(null)}
          />
        </Suspense>
      )}
    </aside>
  );
};
