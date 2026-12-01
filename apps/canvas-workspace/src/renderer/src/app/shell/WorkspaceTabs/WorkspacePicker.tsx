import { useMemo, useState, type KeyboardEvent, type RefObject } from 'react';
import type { FolderEntry, WorkspaceEntry } from '../../../shared/workspaces';
import { AppLogoIcon, NodeGraphIcon, PlusIcon, SettingsIcon } from '../../../components/icons';
import { WorkspaceGlyph } from '../Sidebar/IconPicker/WorkspaceGlyph';
import { Button, Popover, TextField } from '../../../components/ui';
import { useI18n } from '../../../i18n';
import { readRecentWorkspaceIds } from '../recentWorkspaces';

interface Props {
  anchorRef: RefObject<HTMLButtonElement>;
  workspaces: WorkspaceEntry[];
  folders?: FolderEntry[];
  activeId: string;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onOpenSettings?: (workspaceId: string) => void;
  onJoinShared?: () => void;
  onOpenLauncher: () => void;
  onClose: () => void;
}

const EMPTY_FOLDERS: FolderEntry[] = [];

/** Workspaces, most recently opened first, then the rest in sidebar order. */
const byRecency = (workspaces: WorkspaceEntry[]): WorkspaceEntry[] => {
  const rank = new Map(readRecentWorkspaceIds().map((id, index) => [id, index]));
  return workspaces
    .map((workspace, index) => ({ workspace, index }))
    .sort((a, b) => {
      const ra = rank.get(a.workspace.id) ?? Number.MAX_SAFE_INTEGER;
      const rb = rank.get(b.workspace.id) ?? Number.MAX_SAFE_INTEGER;
      return ra - rb || a.index - b.index;
    })
    .map(({ workspace }) => workspace);
};

/**
 * The tab bar's "+" menu: filter and open any workspace in a tab (grouped by
 * folder when folders exist), open workspace settings, create a new one, join
 * a shared canvas, or go to the launcher.
 */
export const WorkspacePicker = ({
  anchorRef,
  workspaces,
  folders = EMPTY_FOLDERS,
  activeId,
  onSelect,
  onCreate,
  onOpenSettings,
  onJoinShared,
  onOpenLauncher,
  onClose,
}: Props) => {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const ordered = useMemo(() => byRecency(workspaces), [workspaces]);
  const needle = query.trim().toLowerCase();
  const folderById = useMemo(() => new Map(folders.map((folder) => [folder.id, folder])), [folders]);
  const matches = useMemo(() => {
    if (!needle) return ordered;
    return ordered.filter((workspace) => {
      if (workspace.name.toLowerCase().includes(needle)) return true;
      const folderName = workspace.folderId ? folderById.get(workspace.folderId)?.name : undefined;
      return Boolean(folderName && folderName.toLowerCase().includes(needle));
    });
  }, [folderById, needle, ordered]);

  const groups = useMemo(() => {
    if (folders.length === 0) {
      return matches.length > 0 ? [{ id: '__all__', name: '', items: matches }] : [];
    }
    const knownFolderIds = new Set(folders.map((folder) => folder.id));
    return [
      ...folders.map((folder) => ({
        id: folder.id,
        name: folder.name,
        items: matches.filter((ws) => ws.folderId === folder.id),
      })),
      {
        id: '__root__',
        name: '',
        items: matches.filter((ws) => !ws.folderId || !knownFolderIds.has(ws.folderId)),
      },
    ].filter((group) => group.items.length > 0);
  }, [folders, matches]);

  const firstVisible = groups[0]?.items[0];

  const choose = (action: () => void) => {
    onClose();
    action();
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (firstVisible) choose(() => onSelect(firstVisible.id));
  };

  const renderWorkspaceRow = (workspace: WorkspaceEntry) => {
    const active = workspace.id === activeId;
    return (
      <div
        key={workspace.id}
        className={`workspace-picker__row${active ? ' workspace-picker__row--active' : ''}`}
      >
        <Button
          size="sm"
          role="menuitem"
          className="workspace-picker__item"
          aria-current={active ? 'page' : undefined}
          onClick={() => choose(() => onSelect(workspace.id))}
          title={workspace.name}
        >
          <WorkspaceGlyph icon={workspace.icon} size={13} />
          <span className="workspace-picker__name">{workspace.name}</span>
        </Button>
        {onOpenSettings && (
          <Button
            variant="icon"
            size="xs"
            className="workspace-picker__settings"
            aria-label={`${workspace.name} — ${t('sidebar.workspaceSettings')}`}
            title={t('sidebar.workspaceSettings')}
            onClick={(event) => {
              event.stopPropagation();
              choose(() => onOpenSettings(workspace.id));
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
      anchorRef={anchorRef}
      placement="bottom"
      align="start"
      gap={4}
      ariaLabel={t('workspaceTabs.open')}
      className="workspace-picker"
      onClose={onClose}
    >
      {/* The panel mounts hidden until it is measured, and a hidden input
          rejects `autoFocus`. The Popover focuses this field once visible. */}
      <TextField
        data-menu-autofocus="true"
        className="workspace-picker__search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={handleInputKeyDown}
        placeholder={t('rightDock.searchWorkspaces')}
        aria-label={t('rightDock.searchWorkspaces')}
      />
      <div className="workspace-picker__list">
        {groups.map((group) => (
          <div key={group.id} className="workspace-picker__group" role="group" aria-label={group.name || undefined}>
            {group.name && <div className="workspace-picker__folder">{group.name}</div>}
            {group.items.map(renderWorkspaceRow)}
          </div>
        ))}
        {matches.length === 0 && (
          <div className="workspace-picker__empty">{t('rightDock.noWorkspacesFound')}</div>
        )}
      </div>
      <div className="workspace-picker__separator" />
      <Button size="sm" role="menuitem" className="workspace-picker__item" onClick={() => choose(onCreate)}>
        <PlusIcon size={13} />
        <span className="workspace-picker__name">{t('launcher.newWorkspace')}</span>
      </Button>
      {onJoinShared && (
        <Button size="sm" role="menuitem" className="workspace-picker__item" onClick={() => choose(onJoinShared)}>
          <NodeGraphIcon size={13} />
          <span className="workspace-picker__name">{t('sidebar.joinSharedCanvas')}</span>
        </Button>
      )}
      <Button size="sm" role="menuitem" className="workspace-picker__item" onClick={() => choose(onOpenLauncher)}>
        <AppLogoIcon size={13} className="workspace-picker__logo" />
        <span className="workspace-picker__name">{t('sidebar.aiChat')}</span>
      </Button>
    </Popover>
  );
};
