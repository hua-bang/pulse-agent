import { lazy, Suspense, useMemo, useSyncExternalStore, type ReactNode, type CSSProperties, type Dispatch, type SetStateAction } from 'react';
import type { WorkspaceEntry } from '../../../../../shared/workspaces';
import { GLOBAL_CHAT_STORE_ID } from '../../../../../../../shared/agent-chat';
import { useI18n } from '../../../../../i18n';
import { focusActiveDockTarget, focusDockLinkTarget } from '../links/dock-browser-commands';
import { handleDockTabListKeyDown } from './dock-accessibility';
import { getDockTabVisualState, type DockTabVisualState } from './dock-tab-visual-state';
import { CHAT_TAB_ID, dockPaneElementId, dockTabElementId } from '../../../../../shared/dock/dock-tab-ids';
import type { DockStore } from '../state/dock-store';
import { idleTabIds } from './dock-tab-cleanup';
import { DockContentTab } from './DockContentTab';
import { DockTabIcon } from './DockTabIcon';
import type { DockComparisonPair, DockState } from '../state/dock-types';
import { disambiguateDockTabLabels, type DockTabSwitcherItem } from './dock-tab-items';
import type { useDockTabDrag } from './useDockTabDrag';
import { useDockTabIndicator } from './useDockTabIndicator';

const DockCreationControls = lazy(() => import('../DockCreationControls').then((m) => ({ default: m.DockCreationControls })));
const TerminalDockTab = lazy(() => import('../content/TerminalDockTab').then((m) => ({ default: m.TerminalDockTab })));
const DockTabSwitcher = lazy(() => import('./DockTabSwitcher').then((m) => ({ default: m.DockTabSwitcher })));

interface Props {
  readingControls?: ReactNode;
  store: DockStore;
  state: DockState;
  activePaneId: string | null;
  splitTabIds?: Readonly<DockComparisonPair>;
  chatTabEnabled: boolean;
  visible: boolean;
  tabStripVisible: boolean;
  tabWidth: number;
  orderedTabIds: readonly string[];
  rovingTabId?: string;
  chatVisual: DockTabVisualState;
  allTabItems: readonly DockTabSwitcherItem[];
  terminalTabsVisible: boolean;
  dockWidth: number;
  tabDrag: ReturnType<typeof useDockTabDrag>;
  workspaces: WorkspaceEntry[];
  activeWorkspaceId: string;
  allowMountedCanvasTabs?: boolean;
  activateFromUser: (tabId: string) => void;
  closeFromUser: (tabId: string) => void;
  setTabMenu: Dispatch<SetStateAction<{ tabId: string; x: number; y: number } | null>>;
  collapseFromUser: () => void;
}

export const DockTabStrip = ({
  readingControls,
  store,
  state,
  activePaneId,
  splitTabIds,
  chatTabEnabled,
  visible,
  tabStripVisible,
  tabWidth,
  orderedTabIds,
  rovingTabId,
  chatVisual,
  allTabItems,
  terminalTabsVisible,
  dockWidth,
  tabDrag,
  workspaces,
  activeWorkspaceId,
  allowMountedCanvasTabs = false,
  activateFromUser,
  closeFromUser,
  setTabMenu,
  collapseFromUser,
}: Props) => {
  const { t } = useI18n();
  const comparisonActive = Boolean(splitTabIds);
  // Read at use: tabs can go stale while nothing re-renders the strip.
  const inactiveTabIds = () => idleTabIds(store.getTabActivity(), store.getSnapshot(), Date.now());
  // Removing or clearing archive entries does not commit dock state.
  useSyncExternalStore(store.archive.subscribe, store.archive.getRevision);
  const archived = store.archive.list(state.activeTerminalWorkspaceId)
    .map(({ tab, closedAt, reason }) => ({ item: tab, closedAt, reason }));
  const tabLabels = useMemo(() => disambiguateDockTabLabels(state.tabs), [state.tabs]);
  // The observer owner mounts with its DOM, including on the first lazy open.
  const tabIndicator = useDockTabIndicator({ scopeId: state.activeTerminalWorkspaceId,
    activeTabId: activePaneId, visible: tabStripVisible,
    previewTabs: state.tabs, terminalTabs: state.terminalTabs, chatTabEnabled, dockWidth });
  return (
    <div
      className="right-dock__tabs"
      data-visible={tabStripVisible}
      style={{ '--dock-tab-width': `${tabWidth}px` } as CSSProperties}
    >
      <div
        ref={tabIndicator.tabsRef}
        className="right-dock__tab-scroll"
        data-split={comparisonActive}
        role="tablist"
        aria-multiselectable={comparisonActive || undefined}
        aria-label={t('rightDock.tabs')}
        onScroll={tabIndicator.update}
        onKeyDown={(event) => handleDockTabListKeyDown(
          event,
          orderedTabIds,
          (tabId) => store.activate(tabId),
        )}
      >
        <span
          className="right-dock__tab-glider"
          aria-hidden="true"
          data-visible={tabIndicator.indicator.visible}
          style={{
            width: tabIndicator.indicator.width,
            transform: `translateX(${tabIndicator.indicator.left}px)`,
          }}
        />
        {chatTabEnabled && (
          <button
            ref={(element) => tabIndicator.registerTab(CHAT_TAB_ID, element)}
            type="button"
            id={dockTabElementId(CHAT_TAB_ID)}
            data-dock-tab-id={CHAT_TAB_ID}
            role="tab"
            aria-controls={dockPaneElementId(CHAT_TAB_ID)}
            aria-selected={chatVisual.selected}
            aria-expanded={chatVisual.splitActive ? chatVisual.splitVisible : undefined}
            className={`right-dock__tab right-dock__tab--chat${chatVisual.focused ? ' right-dock__tab--active' : ''}`}
            data-focused={chatVisual.focused}
            data-split-visible={chatVisual.splitVisible}
            data-split-part={chatVisual.splitPart}
            data-unread={state.chatUnread}
            title={chatVisual.splitPart === 'right' ? `${t('rightDock.rightPane')} · ${t('rightDock.chat')}` : t('rightDock.chat')}
            tabIndex={rovingTabId === CHAT_TAB_ID ? 0 : -1}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => store.activate(CHAT_TAB_ID)}
          >
            <DockTabIcon kind="chat" />
            <span className="right-dock__tab-title">{t('rightDock.chat')}</span>
            <span className="right-dock__tab-unread" aria-hidden="true" />
          </button>
        )}
        {terminalTabsVisible && (
          <Suspense fallback={null}>
            {state.terminalTabs.map((tab) => (
              <TerminalDockTab
                key={tab.id}
                tab={tab}
                visual={getDockTabVisualState(tab.id, activePaneId, splitTabIds)}
                tabIndex={rovingTabId === tab.id ? 0 : -1}
                registerTab={tabIndicator.registerTab}
                onActivate={(id) => store.activate(id)}
                onClose={(id) => {
                  store.closeTerminal(id);
                  focusActiveDockTarget(store);
                }}
                onRename={(id, title) => store.renameTerminal(id, title)}
                onDragStart={tabDrag.onDragStart}
                onDragOver={tabDrag.onDragOver}
                onDragLeave={tabDrag.onDragLeave}
                onDrop={tabDrag.onDrop}
                onDragEnd={tabDrag.clear}
              />
            ))}
          </Suspense>
        )}
        {state.tabs.map((tab) => (
          <DockContentTab
            key={tab.id}
            tab={tab}
            displayTitle={tabLabels.get(tab.id) ?? tab.title}
            visual={getDockTabVisualState(tab.id, activePaneId, splitTabIds)}
            tabIndex={rovingTabId === tab.id ? 0 : -1}
            registerTab={tabIndicator.registerTab}
            onActivate={(id) => store.activate(id)}
            onFocusPage={(id) => focusDockLinkTarget({
              workspaceId: state.activeTerminalWorkspaceId,
              tabId: id,
              url: tab.kind === 'link' ? tab.url : '',
            })}
            onClose={closeFromUser}
            onContextMenu={(tabId, x, y) => setTabMenu({ tabId, x, y })}
            onDragStart={tabDrag.onDragStart}
            onDragOver={tabDrag.onDragOver}
            onDragLeave={tabDrag.onDragLeave}
            onDrop={tabDrag.onDrop}
            onDragEnd={tabDrag.clear}
          />
        ))}
      </div>
      {(allTabItems.length > 0 || archived.length > 0) && (
        <Suspense fallback={null}>
          <DockTabSwitcher key={activeWorkspaceId} items={allTabItems} activeTabId={activePaneId} splitTabIds={splitTabIds}
            archived={archived} onReopen={offset => { store.reopenClosedTab(offset); focusActiveDockTarget(store); }}
            onRemoveArchived={offset => store.archive.remove(state.activeTerminalWorkspaceId, offset)}
            onClearArchive={() => store.archive.clear(state.activeTerminalWorkspaceId)}
            reveal={store.archive}
            onActivate={activateFromUser} onClose={id => store.close(id)}
            lastActiveAt={store.getTabActivity()} getInactiveCount={() => inactiveTabIds().length}
            onCloseInactive={() => { for (const id of inactiveTabIds()) store.close(id, 'idle'); }} />
        </Suspense>
      )}
      {visible && (
        <Suspense fallback={null}>
          <DockCreationControls
            store={store}
            workspaces={workspaces}
            activeWorkspaceId={activeWorkspaceId}
            showTerminal={activeWorkspaceId === GLOBAL_CHAT_STORE_ID || workspaces.some(workspace => workspace.id === activeWorkspaceId)}
            newTabTitle={t('rightDock.newTabTitle')}
            mountedWorkspaceIds={state.mountedWorkspaceIds}
            terminalWorkspaceIds={new Set(Object.keys(state.terminalTabsByWorkspace))}
            allowMountedCanvasTabs={allowMountedCanvasTabs}
          />
        </Suspense>
      )}
      {readingControls}
      <span data-tooltip={t('rightDock.collapse')} className="right-dock__tooltip-wrapper right-dock__tooltip-wrapper--right">
        <button
          type="button"
          className="right-dock__collapse"
          aria-label={t('rightDock.collapseTitle')}
          onClick={collapseFromUser}
        >
          ⇥
        </button>
      </span>
    </div>
  );
};
