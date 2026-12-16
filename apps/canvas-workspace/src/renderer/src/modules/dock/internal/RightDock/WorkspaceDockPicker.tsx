import { useEffect, useMemo, useRef, useState } from 'react';
import type { WorkspaceEntry } from '../../../../shared/workspaces';
import { useI18n } from '../../../../i18n';
import { Button, Modal, TextField, useIndexNav } from '../../../../components/ui';
import { NodeTypeIcon } from '../../../../components/icons';
import './node-dock-picker.css';

interface Props {
  workspaces: WorkspaceEntry[];
  activeWorkspaceId: string;
  /** Workspaces already live in the main Workbench. Background-mounted ones
   *  ARE selectable — selecting tears the live instance down and previews. */
  mountedWorkspaceIds: ReadonlySet<string>;
  /** Workspaces with ≥1 running terminal — not selectable on canvas routes
   *  where eviction would kill their PTYs. */
  terminalWorkspaceIds: ReadonlySet<string>;
  /** True on routes (such as /chat) where the main canvas is hidden and live
   *  Workbench canvases are borrowed via Portal instead of evicted. */
  allowMountedCanvasTabs?: boolean;
  onSelect: (workspace: WorkspaceEntry) => void;
  onClose: () => void;
}

const MAX_RESULTS = 50;

export function filterWorkspaces(
  workspaces: WorkspaceEntry[],
  query: string,
): WorkspaceEntry[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return workspaces.slice(0, MAX_RESULTS);
  return workspaces
    .filter((workspace) => workspace.name.toLowerCase().includes(normalized))
    .slice(0, MAX_RESULTS);
}

/**
 * Searchable workspace switcher for the dock's "+" menu. Selecting a workspace
 * opens its canvas in the dock (or borrows the live canvas via Portal on /chat).
 */
export const WorkspaceDockPicker = ({
  workspaces,
  activeWorkspaceId,
  mountedWorkspaceIds,
  terminalWorkspaceIds,
  allowMountedCanvasTabs = false,
  onSelect,
  onClose,
}: Props) => {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const listRef = useRef<HTMLDivElement>(null);
  const { index, setIndex, move, reset } = useIndexNav();
  const results = useMemo(() => filterWorkspaces(workspaces, query), [workspaces, query]);

  useEffect(() => reset(0), [query, reset]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-ws-index="${index}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [index]);

  // On /chat, live canvases are borrowed via Portal (never evicted or duplicated),
  // so every workspace is selectable. On canvas routes, active and terminal
  // workspaces remain blocked to protect the visible main canvas and live PTYs.
  const isBlocked = (workspace: WorkspaceEntry) =>
    !allowMountedCanvasTabs && (
      workspace.id === activeWorkspaceId || terminalWorkspaceIds.has(workspace.id)
    );

  const choose = (workspace: WorkspaceEntry) => {
    if (isBlocked(workspace)) return;
    onSelect(workspace);
    onClose();
  };

  return (
    <Modal open onClose={onClose} width={520} labelledBy="dock-workspace-picker-title" className="node-dock-picker">
      <div className="node-dock-picker__header">
        <h2 id="dock-workspace-picker-title">{t('rightDock.openCanvas')}</h2>
        <TextField
          autoFocus
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') { event.preventDefault(); move(1, results.length); }
            if (event.key === 'ArrowUp') { event.preventDefault(); move(-1, results.length); }
            if (event.key === 'Enter' && results[index]) choose(results[index]);
          }}
          placeholder={t('rightDock.searchWorkspaces')}
          role="combobox"
          aria-expanded={results.length > 0}
          aria-controls="dock-workspace-picker-results"
          aria-activedescendant={results[index] ? `dock-workspace-option-${index}` : undefined}
        />
      </div>
      <div id="dock-workspace-picker-results" ref={listRef} className="node-dock-picker__results" role="listbox">
        {results.length === 0 ? (
          <div className="node-dock-picker__empty">{t('rightDock.noWorkspacesFound')}</div>
        ) : results.map((workspace, wsIndex) => {
          const blocked = isBlocked(workspace);
          const label = allowMountedCanvasTabs
            ? null
            : workspace.id === activeWorkspaceId
              ? t('rightDock.canvasOpenInMain')
              : terminalWorkspaceIds.has(workspace.id) ? t('rightDock.canvasHasTerminal')
                : mountedWorkspaceIds.has(workspace.id) ? t('rightDock.canvasInUse') : null;
          return (
            <Button
              key={workspace.id}
              id={`dock-workspace-option-${wsIndex}`}
              variant="secondary"
              size="sm"
              role="option"
              aria-selected={wsIndex === index}
              aria-disabled={blocked}
              disabled={blocked}
              data-ws-index={wsIndex}
              className={`node-dock-picker__item${wsIndex === index ? ' node-dock-picker__item--active' : ''}${blocked ? ' node-dock-picker__item--disabled' : ''}`}
              onMouseEnter={() => setIndex(wsIndex)}
              onFocus={() => setIndex(wsIndex)}
              onClick={() => choose(workspace)}
            >
              <NodeTypeIcon type="frame" size={16} colorize />
              <span className="node-dock-picker__copy">
                <strong>{workspace.name}</strong>
                {workspace.rootFolder && <small>{workspace.rootFolder}</small>}
              </span>
              {label && <span className="node-dock-picker__tags">{label}</span>}
            </Button>
          );
        })}
      </div>
    </Modal>
  );
};
