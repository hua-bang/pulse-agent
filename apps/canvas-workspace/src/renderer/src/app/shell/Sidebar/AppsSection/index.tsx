import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { ChevronRightIcon } from '../../../../components/icons';
import { useI18n } from '../../../../i18n';
import { Button } from '../../../../components/ui';
import {
  GlobalMcpAppTile,
  globalMcpAppKey,
  globalMcpAppsStore,
  useGlobalMcpApps,
} from '../../../../modules/mcp-apps/global-apps';
import type { McpAppEntrypointListing } from '../../../../../../shared/mcp-apps';
import './index.css';

const APPS_COLLAPSED_STORAGE_KEY = 'pulse-canvas.sidebar-apps-collapsed';

const readAppsCollapsed = (): boolean => {
  try {
    return window.localStorage.getItem(APPS_COLLAPSED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
};

const writeAppsCollapsed = (collapsed: boolean) => {
  try {
    if (collapsed) window.localStorage.setItem(APPS_COLLAPSED_STORAGE_KEY, '1');
    else window.localStorage.removeItem(APPS_COLLAPSED_STORAGE_KEY);
  } catch {
    // Ignore restricted storage errors.
  }
};

interface Props {
  activeView: string;
  /** Key of the app the main area shows, or null on any other view. */
  activeAppKey: string | null;
  onOpenApp?: (listing: McpAppEntrypointListing) => void;
  /** Whether a child plugin nav route is currently active. */
  hasActiveChild?: boolean;
  /** Plugin page entries, listed before the apps in the same group. */
  children?: ReactNode;
}

/**
 * OpenAI `global` entrypoints, the counterpart of ChatGPT's sidebar apps,
 * as icons on the app rail. Clicking one shows its single live instance in
 * the main area. Plugin pages share the group, so all add-on entries sit
 * together under one collapsible divider.
 */
export const AppsSection = ({
  activeView,
  activeAppKey,
  onOpenApp,
  hasActiveChild = false,
  children,
}: Props) => {
  const { t } = useI18n();
  const listId = useId();
  const [collapsed, setCollapsed] = useState(readAppsCollapsed);
  const { listings, running } = useGlobalMcpApps();

  // No MCP change event reaches the renderer; re-read on every view change,
  // which also covers returning from the Plugins page.
  useEffect(() => {
    if (!onOpenApp) return;
    void globalMcpAppsStore.refresh();
  }, [activeView, onOpenApp]);

  const apps = useMemo(() => {
    if (!onOpenApp) return [];
    const listed = new Set(listings.map(globalMcpAppKey));
    // A running app stays reachable even if its server dropped the entrypoint.
    return [...listings, ...running.filter(app => !listed.has(app.key)).map(app => app.listing)];
  }, [listings, onOpenApp, running]);

  if (apps.length === 0 && !children) return null;

  const hasActiveItem = hasActiveChild || Boolean(activeAppKey && apps.some(listing => globalMcpAppKey(listing) === activeAppKey));
  const toggleLabel = t(collapsed ? 'sidebar.apps.show' : 'sidebar.apps.hide');

  const toggleCollapsed = () => {
    setCollapsed((current) => {
      const next = !current;
      writeAppsCollapsed(next);
      return next;
    });
  };

  return (
    <div
      className={`sidebar-apps-rail${collapsed ? ' sidebar-apps-rail--collapsed' : ''}`}
      role="group"
      aria-label={t('sidebar.apps')}
    >
      <button
        type="button"
        className={`sidebar-apps-rail__toggle${collapsed && hasActiveItem ? ' sidebar-apps-rail__toggle--active' : ''}`}
        onClick={toggleCollapsed}
        aria-expanded={!collapsed}
        aria-controls={listId}
        aria-label={toggleLabel}
        title={toggleLabel}
      >
        <ChevronRightIcon
          size={11}
          className={`sidebar-apps-rail__chevron${collapsed ? '' : ' sidebar-apps-rail__chevron--expanded'}`}
        />
        <span className="sidebar-rail-label">{t('sidebar.apps')}</span>
        {collapsed && hasActiveItem && <span className="sidebar-apps-rail__active-dot" aria-hidden="true" />}
      </button>
      {!collapsed && (
        <div id={listId} className="sidebar-apps-rail__items">
          {children}
          {onOpenApp && apps.map((listing) => {
            const key = globalMcpAppKey(listing);
            return (
              <Button
                key={key}
                variant="icon"
                className={`sidebar-rail-btn sidebar-apps-rail__btn${key === activeAppKey ? ' sidebar-rail-btn--active' : ''}`}
                onClick={() => onOpenApp(listing)}
                title={listing.title}
                aria-label={listing.title}
              >
                <GlobalMcpAppTile title={listing.title} size={18} icon={listing.icon} />
                <span className="sidebar-rail-label">{listing.title}</span>
              </Button>
            );
          })}
        </div>
      )}
    </div>
  );
};
