import type React from 'react';
import { lazy, Suspense, useRef, useState } from 'react';
import type { FolderEntry, WorkspaceEntry } from '../../../shared/workspaces';
import { CloseIcon, ChevronRightIcon, PencilIcon, PlusIcon } from '../../../components/icons';
import { useI18n } from '../../../i18n';
import { isImeComposing } from '../../../utils/ime';
import { WorkspaceGlyph } from './IconPicker/WorkspaceGlyph';

// Loads on first right-click, like the workspace row's menu.
const FolderItemMenu = lazy(() => import('./FolderItemMenu').then((m) => ({ default: m.FolderItemMenu })));
const IconPickerPopover = lazy(() =>
  import('./IconPicker/IconPickerPopover').then((m) => ({ default: m.IconPickerPopover })),
);

interface FolderItemProps {
  folder: FolderEntry;
  folderWorkspaces: WorkspaceEntry[];
  isRenaming: boolean;
  renameValue: string;
  renameFolderInputRef: React.RefObject<HTMLInputElement>;
  isWsDrop: boolean;
  isFolderDrop: boolean;
  onFolderDragStart: (e: React.DragEvent, folderId: string) => void;
  onFolderDragEnd: (e: React.DragEvent) => void;
  onDragOver: (e: React.DragEvent) => void;
  onDragLeave: (e: React.DragEvent) => void;
  onDrop: (e: React.DragEvent) => void;
  onToggle: () => void;
  onStartRename: () => void;
  onRenameChange: (value: string) => void;
  onRenameCommit: () => void;
  onRenameCancel: () => void;
  onSetIcon?: (icon?: string) => void;
  onDelete: () => void;
  onCreateWorkspace: () => void;
  renderWorkspace: (ws: WorkspaceEntry) => React.ReactNode;
  inlineCreateSlot?: React.ReactNode;
}

export const FolderItem = ({
  folder,
  folderWorkspaces,
  isRenaming,
  renameValue,
  renameFolderInputRef,
  isWsDrop,
  isFolderDrop,
  onFolderDragStart,
  onFolderDragEnd,
  onDragOver,
  onDragLeave,
  onDrop,
  onToggle,
  onStartRename,
  onRenameChange,
  onRenameCommit,
  onRenameCancel,
  onSetIcon,
  onDelete,
  onCreateWorkspace,
  renderWorkspace,
  inlineCreateSlot,
}: FolderItemProps) => {
  const { language, t } = useI18n();
  const isOpen = !folder.collapsed;
  const toggleRef = useRef<HTMLButtonElement>(null);
  const iconAnchorRef = useRef<HTMLSpanElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [iconPickerOpen, setIconPickerOpen] = useState(false);
  const run = (action: () => void) => {
    setMenuOpen(false);
    action();
  };

  return (
    <div
      className={`sidebar-folder${isFolderDrop ? ' sidebar-folder--drop-target' : ''}`}
      draggable
      onDragStart={(e) => onFolderDragStart(e, folder.id)}
      onDragEnd={onFolderDragEnd}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <div className="sidebar-folder-header">
        {isRenaming ? (
          <input
            ref={renameFolderInputRef}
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
            ref={toggleRef}
            className="sidebar-folder-toggle"
            onClick={onToggle}
            // Double-click renames and right-click opens the folder actions,
            // like a workspace row. The two clicks of a double-click toggle
            // the folder twice, so it ends where it started.
            onDoubleClick={onStartRename}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenuOpen(true);
            }}
            title={t('sidebar.toggleFolder')}
          >
            <span className={`sidebar-folder-chevron${isOpen ? ' sidebar-folder-chevron--open' : ''}`}>
              <ChevronRightIcon size={10} />
            </span>
            <span
              ref={iconAnchorRef}
              className={`sidebar-folder-icon${onSetIcon ? ' sidebar-icon-trigger' : ''}`}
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
              <WorkspaceGlyph icon={folder.icon} kind="folder" open={isOpen} size={14} />
            </span>
            <span className="sidebar-folder-name">{folder.name}</span>
          </button>
        )}
        {iconPickerOpen && onSetIcon && (
          <Suspense fallback={null}>
            <IconPickerPopover
              anchorRef={iconAnchorRef}
              currentIcon={folder.icon}
              onSelect={onSetIcon}
              onClose={() => setIconPickerOpen(false)}
            />
          </Suspense>
        )}
        {!isRenaming && (
          <div className="sidebar-folder-actions">
            <button
              className="sidebar-folder-action"
              onClick={(e) => { e.stopPropagation(); onCreateWorkspace(); }}
              title={t('sidebar.newWorkspaceInFolder')}
              aria-label={t('sidebar.newWorkspaceInFolder')}
            >
              <PlusIcon size={12} strokeWidth={1.5} />
            </button>
            <button
              className="sidebar-folder-action"
              onClick={(e) => { e.stopPropagation(); onStartRename(); }}
              title={t('sidebar.renameFolder')}
              aria-label={t('sidebar.renameFolder')}
            >
              <PencilIcon size={12} strokeWidth={1.4} />
            </button>
            <button
              className="sidebar-folder-action sidebar-folder-action--danger"
              onClick={(e) => { e.stopPropagation(); onDelete(); }}
              title={t('sidebar.deleteFolder')}
              aria-label={t('sidebar.deleteFolder')}
            >
              <CloseIcon size={12} strokeWidth={1.5} />
            </button>
          </div>
        )}
        {menuOpen && (
          <Suspense fallback={null}>
            <FolderItemMenu
              anchorRef={toggleRef}
              label={folder.name}
              onClose={() => setMenuOpen(false)}
              onCreateWorkspace={() => run(onCreateWorkspace)}
              onRename={() => run(onStartRename)}
              onDelete={() => run(onDelete)}
            />
          </Suspense>
        )}
      </div>

      <div
        className={`sidebar-folder-children${!isOpen ? ' sidebar-folder-children--collapsed' : ''}${isWsDrop ? ' sidebar-drop-zone--active' : ''}`}
        aria-hidden={!isOpen}
      >
        <div className="sidebar-folder-children-inner">
          {folderWorkspaces.map(renderWorkspace)}
          {inlineCreateSlot}
          {folderWorkspaces.length === 0 && !inlineCreateSlot && (
            <div className="sidebar-folder-empty">{t('sidebar.dropWorkspacesHere')}</div>
          )}
        </div>
      </div>
    </div>
  );
};
