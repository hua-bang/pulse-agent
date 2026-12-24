import { lazy, Suspense, useEffect, useRef, useState, type CSSProperties, type MouseEvent } from 'react';
import { SidebarSimple } from '@phosphor-icons/react';
import type { FolderEntry, WorkspaceEntry } from '../../../shared/workspaces';
import { CloseIcon, PlusIcon, SettingsIcon } from '../../../components/icons';
import { WorkspaceGlyph } from '../Sidebar/IconPicker/WorkspaceGlyph';
import { Button, TextField } from '../../../components/ui';
import { useI18n } from '../../../i18n';
import { CLOSE_ACTIVE_TAB_EVENT, REOPEN_CLOSED_TAB_EVENT } from '../../shortcuts/useAppShortcuts';
import { isImeComposing } from '../../../utils/ime';
import { useOpenWorkspaceTabs } from './useOpenWorkspaceTabs';
import { WorkspacePicker } from './WorkspacePicker';
import { PresenceAvatars } from './PresenceAvatars';
import { setRemotePeers, setWorkspaceViewerReadOnly, useRemotePeers } from '../../../shared/remotePresence';
import { isMobileWebViewport } from '../../../shared/canvasMotion';
import './index.css';

// Loads on the first right-click, outside the startup bundle.
const WorkspaceTabMenu = lazy(() => import('./WorkspaceTabMenu').then((m) => ({ default: m.WorkspaceTabMenu })));
const CanvasShareModal = lazy(() =>
  import('../../../modules/settings/workspace').then((m) => ({ default: m.CanvasShareModal })),
);

interface Props {
  workspaces: WorkspaceEntry[];
  folders?: FolderEntry[];
  activeId: string;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onRename: (id: string, name: string) => void;
  /** Opens the launcher; also used when the last tab closes. */
  onOpenLauncher: () => void;
  /** Whether the workspace panel beside the rail is closed. */
  panelCollapsed: boolean;
  onTogglePanel: () => void;
  onOpenSettings?: (workspaceId: string) => void;
  onExportWorkspace?: (workspaceId: string) => void;
  onDeleteWorkspace?: (workspaceId: string) => void;
  onRequestJoinShared?: () => void;
}

/** Open workspaces as tabs above the canvas, like browser tabs. */
export const WorkspaceTabs = ({
  workspaces,
  folders,
  activeId,
  onSelect,
  onCreate,
  onRename,
  onOpenLauncher,
  panelCollapsed,
  onTogglePanel,
  onOpenSettings,
  onExportWorkspace,
  onDeleteWorkspace,
  onRequestJoinShared,
}: Props) => {
  const { t } = useI18n();
  const newButtonRef = useRef<HTMLButtonElement>(null);
  const shareButtonRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLElement>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [remoteBadge, setRemoteBadge] = useState<{
    hosted: boolean;
    connected: boolean;
    shareRole?: string;
    onlineClients?: number;
  }>({ hosted: false, connected: true });
  const remotePeers = useRemotePeers(activeId);
  const liveOnlineCount = remoteBadge.hosted && remoteBadge.connected ? remotePeers.length + 1 : 0;
  const menuAnchorRef = useRef<HTMLButtonElement | null>(null);
  const [menuTabId, setMenuTabId] = useState<string | null>(null);
  // Like Chrome: closing a tab keeps the others at their width until the
  // pointer leaves the bar, so the next close button stays under it.
  const [frozenWidth, setFrozenWidth] = useState<number | null>(null);
  // Double-clicking a tab name edits it in place.
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const { openIds, close, closeOthers, takeClosed } = useOpenWorkspaceTabs(workspaces, activeId);
  const byId = new Map(workspaces.map((ws) => [ws.id, ws]));
  const tabs = openIds.flatMap((id) => {
    const workspace = byId.get(id);
    return workspace ? [workspace] : [];
  });
  const activeWorkspace = byId.get(activeId);

  useEffect(() => {
    const api = window.canvasWorkspace?.remoteVps;
    if (!api || !activeId) {
      setRemoteBadge({ hosted: false, connected: true });
      return;
    }
    let cancelled = false;
    void api.getConfig(activeId).then(async (res) => {
      if (cancelled) return;
      const cfg = res.ok ? res.config : null;
      if (!cfg || cfg.storage === 'local') {
        setRemoteBadge({ hosted: false, connected: true });
        setWorkspaceViewerReadOnly(activeId, false);
        setRemotePeers(activeId, []);
        return;
      }
      setWorkspaceViewerReadOnly(activeId, cfg.shareRole === 'viewer');
      setRemoteBadge((prev) => ({
        hosted: true,
        connected: prev.hosted ? prev.connected : true,
        shareRole: cfg.shareRole,
        onlineClients: prev.hosted ? prev.onlineClients : undefined,
      }));
      const status = await api.getStatus(activeId).catch(() => null);
      if (cancelled || !status) return;
      setRemoteBadge({
        hosted: true,
        connected: status.connected,
        shareRole: cfg.shareRole,
        onlineClients: status.onlineClients,
      });
    });
    return () => {
      cancelled = true;
    };
  }, [activeId, shareOpen]);

  useEffect(() => {
    if (isMobileWebViewport()) return;
    const api = window.canvasWorkspace?.remoteVps;
    if (!api?.getPresence || !activeId || !remoteBadge.hosted) return;
    let cancelled = false;
    const poll = () => {
      if (document.hidden) return;
      void api.getPresence?.(activeId).then((res) => {
        if (!cancelled && res.ok) setRemotePeers(activeId, res.peers);
      }).catch(() => undefined);
    };
    poll();
    const timer = window.setInterval(poll, 8_000);
    const onVisible = () => {
      if (!document.hidden) poll();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [activeId, remoteBadge.hosted]);

  // Tabs keep their width when the dock opens, so the active one can sit past
  // the visible edge of the list. Keep it in view on switch and on resize.
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const reveal = () => list
      .querySelector('.workspace-tabs__tab--active')
      ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    reveal();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(reveal);
    observer.observe(list);
    return () => observer.disconnect();
  }, [activeId, tabs.length]);

  const onClose = (id: string) => {
    const next = close(id);
    if (id !== activeId) return;
    if (next) onSelect(next);
    else onOpenLauncher();
  };

  // Mod+W from the app shortcut layer. The ref keeps one listener while
  // onClose changes every render.
  const closeActiveRef = useRef(() => {});
  closeActiveRef.current = () => {
    if (activeId) onClose(activeId);
  };
  // Mod+Shift+T: selecting the workspace opens its tab again.
  const reopenRef = useRef(() => {});
  reopenRef.current = () => {
    const id = takeClosed();
    if (id) onSelect(id);
  };
  useEffect(() => {
    const close = () => closeActiveRef.current();
    const reopen = () => reopenRef.current();
    window.addEventListener(CLOSE_ACTIVE_TAB_EVENT, close);
    window.addEventListener(REOPEN_CLOSED_TAB_EVENT, reopen);
    return () => {
      window.removeEventListener(CLOSE_ACTIVE_TAB_EVENT, close);
      window.removeEventListener(REOPEN_CLOSED_TAB_EVENT, reopen);
    };
  }, []);

  const closeFromPointer = (event: MouseEvent<HTMLElement>, id: string) => {
    const tab = event.currentTarget.closest('.workspace-tabs__tab');
    if (tab) setFrozenWidth(tab.getBoundingClientRect().width);
    onClose(id);
  };

  const openTabMenu = (event: MouseEvent<HTMLElement>, id: string) => {
    event.preventDefault();
    menuAnchorRef.current = event.currentTarget.querySelector('.workspace-tabs__select');
    setMenuTabId(id);
  };

  const keepOnlyTab = (id: string) => {
    closeOthers(id);
    if (id !== activeId) onSelect(id);
  };

  const startRename = (workspace: WorkspaceEntry) => {
    setRenamingId(workspace.id);
    setRenameValue(workspace.name);
  };

  const commitRename = () => {
    // onRename ignores a blank or unchanged name.
    if (renamingId) onRename(renamingId, renameValue);
    setRenamingId(null);
  };

  const menuTab = menuTabId ? byId.get(menuTabId) : undefined;

  const handleAuxClick = (event: MouseEvent<HTMLElement>, id: string) => {
    if (event.button !== 1) return;
    event.preventDefault();
    closeFromPointer(event, id);
  };

  return (
    <div className="workspace-tabs" onMouseLeave={() => setFrozenWidth(null)}>
      {/* With the panel closed, the rail icon is the only other way back, and
          it does not read as a toggle. */}
      {panelCollapsed && (
        <Button
          variant="icon"
          size="sm"
          className="workspace-tabs__panel"
          onClick={onTogglePanel}
          title={t('sidebar.expand')}
          aria-label={t('sidebar.expand')}
        >
          <SidebarSimple size={14} />
        </Button>
      )}
      <nav
        ref={listRef}
        className="workspace-tabs__list"
        aria-label={t('workspaceTabs.label')}
        data-frozen={frozenWidth !== null || undefined}
        onWheel={(event) => {
          if (event.ctrlKey || event.metaKey || event.deltaY === 0) return;
          const list = listRef.current;
          if (!list || list.scrollWidth <= list.clientWidth) return;
          list.scrollLeft += event.deltaY;
        }}
        style={{
          '--tab-count': tabs.length,
          ...(frozenWidth !== null ? { '--tab-frozen-width': `${frozenWidth}px` } : {}),
        } as CSSProperties}
      >
        {tabs.map((workspace) => {
          const active = workspace.id === activeId;
          return (
            <div
              key={workspace.id}
              className={`workspace-tabs__tab${active ? ' workspace-tabs__tab--active' : ''}`}
              onMouseDown={(event) => {
                if (event.button === 1) event.preventDefault();
              }}
              onAuxClick={(event) => handleAuxClick(event, workspace.id)}
              onContextMenu={(event) => openTabMenu(event, workspace.id)}
            >
              {renamingId === workspace.id ? (
                <div className="workspace-tabs__select workspace-tabs__select--renaming">
                  <WorkspaceGlyph icon={workspace.icon} size={13} />
                  <TextField
                    className="workspace-tabs__rename"
                    value={renameValue}
                    aria-label={t('workspaceTabs.rename')}
                    autoFocus
                    onFocus={(event) => event.currentTarget.select()}
                    onChange={(event) => setRenameValue(event.target.value)}
                    onBlur={commitRename}
                    onKeyDown={(event) => {
                      if (isImeComposing(event)) return;
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        event.stopPropagation();
                        commitRename();
                      } else if (event.key === 'Escape') {
                        event.preventDefault();
                        event.stopPropagation();
                        setRenamingId(null);
                      }
                    }}
                  />
                </div>
              ) : (
                <Button
                  variant="secondary"
                  size="sm"
                  aria-current={active ? 'page' : undefined}
                  className="workspace-tabs__select"
                  onClick={() => onSelect(workspace.id)}
                  onDoubleClick={() => startRename(workspace)}
                  title={workspace.name}
                >
                  <WorkspaceGlyph icon={workspace.icon} size={13} />
                  <span className="workspace-tabs__name">{workspace.name}</span>
                </Button>
              )}
              {onOpenSettings && (
                <Button
                  variant="icon"
                  size="xs"
                  className="workspace-tabs__settings"
                  onClick={(event) => {
                    event.stopPropagation();
                    onOpenSettings(workspace.id);
                  }}
                  title={t('sidebar.workspaceSettings')}
                  aria-label={`${workspace.name} — ${t('sidebar.workspaceSettings')}`}
                >
                  <SettingsIcon size={12} />
                </Button>
              )}
              <Button
                variant="icon"
                size="xs"
                className="workspace-tabs__close"
                onClick={(event) => closeFromPointer(event, workspace.id)}
                title={t('workspaceTabs.close', { name: workspace.name })}
                aria-label={t('workspaceTabs.close', { name: workspace.name })}
              >
                <CloseIcon size={11} />
              </Button>
            </div>
          );
        })}
      </nav>
      <Button
        ref={newButtonRef}
        variant="icon"
        size="sm"
        className="workspace-tabs__new"
        onClick={() => {
          setFrozenWidth(null);
          setPickerOpen((open) => !open);
        }}
        title={t('workspaceTabs.open')}
        aria-label={t('workspaceTabs.open')}
        aria-haspopup="menu"
        aria-expanded={pickerOpen}
      >
        <PlusIcon size={13} />
      </Button>
      {onOpenSettings && activeId && remoteBadge.hosted && (
        <PresenceAvatars workspaceId={activeId} />
      )}
      {onOpenSettings && activeId && (
        <Button
          ref={shareButtonRef}
          variant="secondary"
          size="sm"
          className="workspace-tabs__share"
          aria-haspopup="dialog"
          aria-expanded={shareOpen}
          onClick={() => setShareOpen((prev) => !prev)}
        >
          {remoteBadge.hosted && (
            <span
              className={`workspace-tabs__share-dot${!remoteBadge.connected ? ' workspace-tabs__share-dot--offline' : ''}`}
              aria-hidden="true"
            />
          )}
          <span>
            {t(
              !remoteBadge.hosted
                ? 'workspaceTabs.share'
                : !remoteBadge.connected
                  ? 'workspaceTabs.sharedOffline'
                  : remoteBadge.shareRole === 'viewer'
                    ? 'workspaceTabs.sharedReadOnly'
                    : remoteBadge.shareRole
                      ? liveOnlineCount > 1
                        ? 'workspaceTabs.sharedOnline'
                        : 'workspaceTabs.shared'
                      : liveOnlineCount > 1
                        ? 'workspaceTabs.shareOnline'
                        : 'workspaceTabs.share',
              { count: liveOnlineCount },
            )}
          </span>
        </Button>
      )}
      {menuTab && (
        <Suspense fallback={null}>
          <WorkspaceTabMenu
            anchorRef={menuAnchorRef}
            name={menuTab.name}
            canCloseOthers={tabs.length > 1}
            onClose={() => setMenuTabId(null)}
            onCloseTab={() => {
              setMenuTabId(null);
              onClose(menuTab.id);
            }}
            onCloseOthers={() => {
              setMenuTabId(null);
              keepOnlyTab(menuTab.id);
            }}
          />
        </Suspense>
      )}
      {pickerOpen && (
        <WorkspacePicker
          anchorRef={newButtonRef}
          workspaces={workspaces}
          folders={folders}
          activeId={activeId}
          onSelect={onSelect}
          onCreate={onCreate}
          onOpenSettings={onOpenSettings}
          onJoinShared={onRequestJoinShared}
          onOpenLauncher={onOpenLauncher}
          onClose={() => setPickerOpen(false)}
        />
      )}
      {shareOpen && (
        <Suspense fallback={null}>
          <CanvasShareModal
            open={shareOpen}
            anchorRef={shareButtonRef}
            workspaceId={activeId}
            workspaceName={activeWorkspace?.name ?? ''}
            onClose={() => setShareOpen(false)}
            onOpenWorkspaceSettings={onOpenSettings}
            onExportWorkspace={onExportWorkspace}
            onLeftSharedWorkspace={(leftId) => {
              if (onDeleteWorkspace && workspaces.length > 1) {
                onDeleteWorkspace(leftId);
              } else {
                onClose(leftId);
              }
            }}
          />
        </Suspense>
      )}
    </div>
  );
};
