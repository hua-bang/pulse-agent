import type React from 'react';
import { lazy, Suspense, useRef, useState } from 'react';
import type { WorkspaceEntry } from '../../../shared/workspaces';
import { MoreIcon } from '../../../components/icons';
import { Button } from '../../../components/ui';
import { useI18n } from '../../../i18n';
import { isImeComposing } from '../../../utils/ime';
import { WorkspaceGlyph } from './IconPicker/WorkspaceGlyph';

// The menu (and Popover's positioning hooks) loads on first open, which keeps
// it out of the startup bundle.
const WorkspaceItemMenu = lazy(() => import('./WorkspaceItemMenu').then((m) => ({ default: m.WorkspaceItemMenu })));
const IconPickerPopover = lazy(() =>
  import('./IconPicker/IconPickerPopover').then((m) => ({ default: m.IconPickerPopover })),
);

export interface WorkspaceItemProps {
  ws: WorkspaceEntry;
  activeId: string;
  activeView: string;
  isOnlyWorkspace: boolean;
  isRenaming: boolean;
  renameValue: string;
  renameInputRef: React.RefObject<HTMLInputElement>;
  isDropBefore: boolean;
  onSelect: (id: string) => void;
  onStartRename: (ws: WorkspaceEntry) => void;
  onRenameChange: (value: string) => void;
  onRenameCommit: () => void;
  onRenameCancel: () => void;
  onSetIcon?: (id: string, icon?: string) => void;
  onDelete: (id: string) => void;
  onExport: (id: string) => void;
  onPushToDevice?: (ws: WorkspaceEntry) => void;
  onOpenSettings: (id: string) => void;
  onDragStart: (e: React.DragEvent, id: string) => void;
  onDragEnd: (e: React.DragEvent) => void;
  onReorderDragOver: (e: React.DragEvent) => void;
  onReorderDragLeave: (e: React.DragEvent) => void;
  onReorderDrop: (e: React.DragEvent) => void;
}

export const WorkspaceItem = ({
  ws,
  activeId,
  activeView,
  isOnlyWorkspace,
  isRenaming,
  renameValue,
  renameInputRef,
  isDropBefore,
  onSelect,
  onStartRename,
  onRenameChange,
  onRenameCommit,
  onRenameCancel,
  onSetIcon,
  onDelete,
  onExport,
  onPushToDevice,
  onOpenSettings,
  onDragStart,
  onDragEnd,
  onReorderDragOver,
  onReorderDragLeave,
  onReorderDrop,
}: WorkspaceItemProps) => {
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const iconAnchorRef = useRef<HTMLSpanElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [iconPickerOpen, setIconPickerOpen] = useState(false);
  // One "more" button keeps the name readable on hover; four inline
  // actions cut most names down to a few characters.
  const run = (action: () => void) => {
    setMenuOpen(false);
    action();
  };
  const { language, t } = useI18n();

  return (
    <div
      className={`sidebar-workspace-entry${isDropBefore ? ' sidebar-workspace-entry--drop-before' : ''}`}
      draggable
      onDragStart={(e) => onDragStart(e, ws.id)}
      onDragEnd={onDragEnd}
      onDragOver={onReorderDragOver}
      onDragLeave={onReorderDragLeave}
      onDrop={onReorderDrop}
    >
      <div className="sidebar-item-row">
        {isRenaming ? (
          <input
            ref={renameInputRef}
            className="sidebar-rename-input"
            value={renameValue}
            onChange={(e) => onRenameChange(e.target.value)}
            onBlur={onRenameCommit}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                e.stopPropagation();
                onRenameCommit();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                onRenameCancel();
              }
            }}
          />
        ) : (
          <button
            className={`sidebar-item${activeId === ws.id && activeView === 'canvas' ? ' sidebar-item--active' : ''}`}
            onClick={() => onSelect(ws.id)}
            // Double-click renames and right-click opens the same menu as
            // the "more" button, matching other sidebars.
            onDoubleClick={() => onStartRename(ws)}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenuOpen(true);
            }}
            title={ws.name}
          >
            <span
              ref={iconAnchorRef}
              className={`sidebar-item-icon${onSetIcon ? ' sidebar-icon-trigger' : ''}`}
              title={onSetIcon ? (language === 'zh' ? '点击更换图标' : 'Change icon') : undefined}
              onClick={
                onSetIcon
                  ? (e) => {
                      e.stopPropagation();
                      setIconPickerOpen((open) => !open);
                    }
                  : undefined
              }
              onDoubleClick={onSetIcon ? (e) => e.stopPropagation() : undefined}
            >
              <WorkspaceGlyph icon={ws.icon} kind="workspace" size={14} />
            </span>
            <span className="sidebar-item-name">{ws.name}</span>
          </button>
        )}
        {!isRenaming && (
          <Button
            ref={menuButtonRef}
            variant="icon"
            size="xs"
            className={`sidebar-item-more${menuOpen ? ' sidebar-item-more--open' : ''}`}
            title={t('sidebar.workspaceActions', { name: ws.name })}
            aria-label={t('sidebar.workspaceActions', { name: ws.name })}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((open) => !open)}
          >
            <MoreIcon size={16} />
          </Button>
        )}
        {iconPickerOpen && onSetIcon && (
          <Suspense fallback={null}>
            <IconPickerPopover
              anchorRef={iconAnchorRef}
              currentIcon={ws.icon}
              onSelect={(icon) => onSetIcon(ws.id, icon)}
              onClose={() => setIconPickerOpen(false)}
            />
          </Suspense>
        )}
        {menuOpen && (
          <Suspense fallback={null}>
            <WorkspaceItemMenu
              anchorRef={menuButtonRef}
              label={t('sidebar.workspaceActions', { name: ws.name })}
              canDelete={!isOnlyWorkspace}
              onClose={() => setMenuOpen(false)}
              onRename={() => run(() => onStartRename(ws))}
              onOpenSettings={() => run(() => onOpenSettings(ws.id))}
              onExport={() => run(() => onExport(ws.id))}
              onPushToDevice={onPushToDevice ? () => run(() => onPushToDevice(ws)) : undefined}
              onDelete={() => run(() => onDelete(ws.id))}
            />
          </Suspense>
        )}
      </div>
    </div>
  );
};
