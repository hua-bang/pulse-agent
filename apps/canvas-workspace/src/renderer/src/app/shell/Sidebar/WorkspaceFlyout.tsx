import { useEffect, useState, type RefObject } from 'react';
import type { FolderEntry, WorkspaceEntry } from '../../../shared/workspaces';
import { PlusIcon, SettingsIcon } from '../../../components/icons';
import { WorkspaceGlyph } from './IconPicker/WorkspaceGlyph';
import { Button, Popover } from '../../../components/ui';
import { useI18n } from '../../../i18n';
import './WorkspaceFlyout.css';

/** Short pause before opening, so the pointer can cross the rail without a flash. */
const HOVER_OPEN_DELAY_MS = 120;
/** Grace period for the pointer to cross the gap into the portaled panel. */
const HOVER_CLOSE_DELAY_MS = 240;

interface WorkspaceFlyoutProps {
  anchorRef: RefObject<HTMLElement>;
  /** The pointer is over the rail's Workspaces icon. */
  triggerHovered: boolean;
  workspaces: WorkspaceEntry[];
  folders: FolderEntry[];
  activeId: string;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onOpenSettings?: (id: string) => void;
}

/**
 * The workspace list beside the narrow rail's Workspaces icon, so switching
 * canvases does not need the wide rail. Folders keep the tree's order. The
 * rail only reports hover; this lazy module owns the open/close timing so it
 * stays out of the startup bundle.
 */
const WorkspaceFlyout = ({
  anchorRef,
  triggerHovered,
  workspaces,
  folders,
  activeId,
  onSelect,
  onCreate,
  onOpenSettings,
}: WorkspaceFlyoutProps) => {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [panelHovered, setPanelHovered] = useState(false);
  const hovered = triggerHovered || panelHovered;

  useEffect(() => {
    const timer = window.setTimeout(() => setOpen(hovered), hovered ? HOVER_OPEN_DELAY_MS : HOVER_CLOSE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [hovered]);

  if (!open) return null;

  const close = () => {
    setOpen(false);
    setPanelHovered(false);
  };
  const rect = anchorRef.current?.getBoundingClientRect();

  const groups = [
    ...folders.map((folder) => ({
      id: folder.id,
      name: folder.name,
      items: workspaces.filter((ws) => ws.folderId === folder.id),
    })),
    { id: '__root__', name: '', items: workspaces.filter((ws) => !ws.folderId) },
  ].filter((group) => group.items.length > 0);

  const renderItem = (ws: WorkspaceEntry) => {
    const active = ws.id === activeId;
    return (
      <div
        key={ws.id}
        className={`sidebar-flyout-row${active ? ' sidebar-flyout-row--active' : ''}`}
      >
        <Button
          size="sm"
          role="menuitem"
          className={`sidebar-item-menu-item sidebar-flyout-item${active ? ' sidebar-flyout-item--active' : ''}`}
          aria-current={active ? 'true' : undefined}
          onClick={() => {
            onSelect(ws.id);
            close();
          }}
        >
          <WorkspaceGlyph icon={ws.icon} size={13} />
          <span className="sidebar-flyout-name">{ws.name}</span>
        </Button>
        {onOpenSettings && (
          <Button
            variant="icon"
            size="xs"
            className="sidebar-flyout-settings"
            aria-label={`${ws.name} — ${t('sidebar.workspaceSettings')}`}
            title={t('sidebar.workspaceSettings')}
            onClick={(event) => {
              event.stopPropagation();
              onOpenSettings(ws.id);
              close();
            }}
          >
            <SettingsIcon size={12} />
          </Button>
        )}
      </div>
    );
  };

  return (
    <Popover
      x={(rect?.right ?? 0) + 8}
      y={(rect?.top ?? 0) - 4}
      autoFocus={false}
      keyboardNavigation={false}
      ariaLabel={t('sidebar.workspaces')}
      className="sidebar-item-menu sidebar-flyout"
      onClose={close}
      onMouseEnter={() => setPanelHovered(true)}
      onMouseLeave={() => setPanelHovered(false)}
    >
      <div className="sidebar-flyout-title">{t('sidebar.workspaces')}</div>
      {groups.map((group) => (
        <div key={group.id} className="sidebar-flyout-group" role="group" aria-label={group.name || undefined}>
          {group.name && <div className="sidebar-flyout-folder">{group.name}</div>}
          {group.items.map(renderItem)}
        </div>
      ))}
      <div className="sidebar-flyout-group">
        <Button
          size="sm"
          role="menuitem"
          className="sidebar-item-menu-item sidebar-flyout-item"
          onClick={() => {
            onCreate();
            close();
          }}
        >
          <PlusIcon size={13} />
          <span className="sidebar-flyout-name">{t('launcher.newWorkspace')}</span>
        </Button>
      </div>
    </Popover>
  );
};

// Default export keeps the rail's lazy() import free of a re-wrap.
export default WorkspaceFlyout;
