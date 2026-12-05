import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import type { PluginNavItem } from '../../../../../plugins/types';
import type { FolderEntry, WorkspaceEntry } from '../../../shared/workspaces';
import type { McpAppEntrypointListing } from '../../../../../shared/mcp-apps';
import {
  AppLogoIcon,
  ChevronRightIcon,
  KnowledgeStoreIcon,
  NodeGraphIcon,
  PluginIcon,
  ScheduledIcon,
  SettingsIcon,
  WorkspaceIcon,
} from '../../../components/icons';
import { useI18n } from '../../../i18n';
import { formatShortcutId } from '../../../shortcuts/registry';
import { AppsSection } from './AppsSection';
// Loaded on first hover, so the flyout stays out of the startup bundle.
const WorkspaceFlyout = lazy(() => import('./WorkspaceFlyout'));
// Only rendered once a plugin registers a nav item.
const PluginNavGroup = lazy(() => import('./PluginNavGroup'));

/** What the narrow rail's workspace flyout lists and opens. */
interface WorkspaceFlyoutData {
  workspaces: WorkspaceEntry[];
  folders: FolderEntry[];
  activeId: string;
  onSelect: (id: string) => void;
  /** Creates an untitled workspace and opens it. */
  onCreate: () => void;
  onOpenSettings?: (id: string) => void;
}

interface SidebarRailProps {
  activeView: string;
  panelCollapsed: boolean;
  onTogglePanel: () => void;
  /** Wide rail: a label beside each icon. */
  expanded: boolean;
  onToggleExpanded: () => void;
  onEnterHome: () => void;
  onEnterCanvas: () => void;
  onEnterNodes: () => void;
  onEnterGraph: () => void;
  onEnterSkills: () => void;
  onEnterScheduled: () => void;
  onOpenAppSettings: () => void;
  nodesEnabled: boolean;
  graphEnabled: boolean;
  enableSkills: boolean;
  enableScheduled: boolean;
  pluginNavItems: ReadonlyArray<PluginNavItem>;
  onNavigate: (path: string) => void;
  activeMcpAppKey: string | null;
  onOpenMcpApp?: (listing: McpAppEntrypointListing) => void;
  /** The workspace tree the wide rail shows under its destinations. */
  tree?: ReactNode;
  /** Workspaces listed on hover over the narrow rail's Workspaces icon. */
  workspaceFlyout: WorkspaceFlyoutData;
}

interface RailButtonProps {
  active: boolean;
  label: string;
  title?: string;
  /** Keep the label for assistive tech only, even on the wide rail. */
  iconOnly?: boolean;
  /** A keyboard chord the wide rail shows beside the label on hover. */
  shortcut?: string;
  onClick: () => void;
  children: ReactNode;
}

const RailButton = ({ active, label, title, iconOnly, shortcut, onClick, children }: RailButtonProps) => (
  <button
    type="button"
    className={`sidebar-rail-btn${active ? ' sidebar-rail-btn--active' : ''}`}
    onClick={onClick}
    title={title ?? label}
    aria-label={label}
    aria-current={active ? 'page' : undefined}
  >
    {children}
    {!iconOnly && <span className="sidebar-rail-label">{label}</span>}
    {!iconOnly && shortcut && <kbd className="sidebar-rail-kbd">{shortcut}</kbd>}
  </button>
);

/**
 * The always-visible app rail: one icon per top-level destination, with
 * the label toggle and Settings pinned to the bottom. The workspace panel
 * beside it collapses; the rail never does, but it can widen to show labels
 * and the workspace tree.
 */
export const SidebarRail = ({
  activeView,
  panelCollapsed,
  onTogglePanel,
  expanded,
  onToggleExpanded,
  onEnterHome,
  onEnterCanvas,
  onEnterNodes,
  onEnterGraph,
  onEnterSkills,
  onEnterScheduled,
  onOpenAppSettings,
  nodesEnabled,
  graphEnabled,
  enableSkills,
  enableScheduled,
  pluginNavItems,
  onNavigate,
  activeMcpAppKey,
  onOpenMcpApp,
  tree,
  workspaceFlyout,
}: SidebarRailProps) => {
  const { t } = useI18n();
  // null until the first hover, so the lazy flyout loads only when used.
  const [flyoutHovered, setFlyoutHovered] = useState<boolean | null>(null);
  const [localHostOnline, setLocalHostOnline] = useState(false);
  const flyoutAnchorRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const getStatus = window.canvasWorkspace?.remoteVps?.getLocalHostStatus;
    if (!getStatus) return;
    let cancelled = false;
    void getStatus()
      .then((res) => {
        if (!cancelled) setLocalHostOnline(Boolean(res?.ok && res?.running));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [activeView]);
  // The wide rail already lists workspaces, so only the narrow rail hovers.
  const flyoutEnabled = !expanded;
  // Pulse Agent is one destination: the launcher, plus the chat page that
  // its questions and recent chats open. On the canvas the Workspaces icon
  // opens or closes the panel; elsewhere it returns to the canvas.
  const handleWorkspaces = activeView === 'canvas' ? onTogglePanel : onEnterCanvas;
  const settingsShortcut = formatShortcutId('app.openSettings');
  const pluginEntries = pluginNavItems.length > 0 ? (
    <Suspense fallback={null}>
      <PluginNavGroup items={pluginNavItems} activeView={activeView} onNavigate={onNavigate} />
    </Suspense>
  ) : null;

  return (
    <nav className="sidebar-rail" aria-label={t('sidebar.railLabel')}>
      <RailButton
        active={activeView === 'home' || activeView === 'chat'}
        label={t('sidebar.aiChat')}
        title={t('sidebar.aiChatTitle')}
        onClick={onEnterHome}
      >
        <AppLogoIcon size={18} />
      </RailButton>
      <span
        ref={flyoutAnchorRef}
        onMouseEnter={() => setFlyoutHovered(true)}
        onMouseLeave={() => setFlyoutHovered(false)}
      >
        <RailButton
          active={activeView === 'canvas'}
          label={t('sidebar.workspaces')}
          // The flyout names the destination, so skip the native tooltip.
          title={flyoutEnabled
            ? ''
            : activeView === 'canvas' ? t(panelCollapsed ? 'sidebar.expand' : 'sidebar.collapse') : undefined}
          onClick={handleWorkspaces}
        >
          <WorkspaceIcon size={16} />
        </RailButton>
      </span>
      {flyoutEnabled && flyoutHovered !== null && (
        <Suspense fallback={null}>
          <WorkspaceFlyout {...workspaceFlyout} anchorRef={flyoutAnchorRef} triggerHovered={flyoutHovered} />
        </Suspense>
      )}
      {nodesEnabled && (
        <RailButton
          active={activeView === 'nodes' || activeView === 'node-detail' || activeView === 'graph'}
          label={t('sidebar.nodes')}
          onClick={onEnterNodes}
        >
          <KnowledgeStoreIcon size={15} />
        </RailButton>
      )}
      {graphEnabled && (
        <RailButton
          active={activeView === 'graph'}
          label={t('sidebar.graph')}
          title={t('sidebar.graphTitle')}
          onClick={onEnterGraph}
        >
          <NodeGraphIcon size={15} />
        </RailButton>
      )}
      {enableSkills && (
        <RailButton
          active={activeView === 'skills' || activeView === 'plugins'}
          label={t('sidebar.skills')}
          title={t('sidebar.skillsTitle')}
          onClick={onEnterSkills}
        >
          <PluginIcon size={15} />
        </RailButton>
      )}
      {enableScheduled && (
        <RailButton
          active={activeView === 'scheduled' || activeView === 'scheduled-task'}
          label={t('sidebar.scheduled')}
          title={t('sidebar.scheduledTitle')}
          onClick={onEnterScheduled}
        >
          <ScheduledIcon size={15} />
        </RailButton>
      )}
      {onOpenMcpApp ? (
        <AppsSection activeView={activeView} activeAppKey={activeMcpAppKey} onOpenApp={onOpenMcpApp}>
          {pluginEntries}
        </AppsSection>
      ) : pluginEntries && (
        <div className="sidebar-apps-rail" role="group" aria-label={t('sidebar.apps')}>
          {pluginEntries}
        </div>
      )}
      {tree}
      <div className="sidebar-rail-spacer" />
      <RailButton
        active={false}
        label={t('sidebar.devices')}
        title={t('sidebar.devicesTitle')}
        onClick={() => onNavigate('/settings?section=devices')}
      >
        <span className="sidebar-rail-device-icon">
          <svg
            width="15"
            height="15"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <rect x="1.5" y="2.5" width="9.5" height="7" rx="1.2" />
            <path d="M1 11.5h10.5" />
            <rect x="11.2" y="6.2" width="3.8" height="7.3" rx="0.9" />
          </svg>
          {localHostOnline && <span className="sidebar-rail-online-dot" aria-hidden="true" />}
        </span>
      </RailButton>
      <div className="sidebar-rail-footer">
        <RailButton
          active={false}
          label={t(expanded ? 'sidebar.hideLabels' : 'sidebar.showLabels')}
          iconOnly
          onClick={onToggleExpanded}
        >
          <ChevronRightIcon size={12} className="sidebar-rail-chevron" />
        </RailButton>
        <RailButton
          active={activeView === 'settings'}
          label={t('sidebar.settings')}
          title={`${t('sidebar.settings')} (${settingsShortcut})`}
          shortcut={settingsShortcut}
          onClick={onOpenAppSettings}
        >
          <SettingsIcon size={15} strokeWidth={1.4} />
        </RailButton>
      </div>
    </nav>
  );
};
