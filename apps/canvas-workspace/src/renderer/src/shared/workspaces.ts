export interface WorkspaceEntry {
  id: string;
  name: string;
  icon?: string;
  rootFolder?: string;
  folderId?: string;
}

export interface FolderEntry {
  id: string;
  name: string;
  icon?: string;
  collapsed?: boolean;
}

export interface WorkspaceDeleteResult {
  ok: boolean;
  error?: string;
  switchedActive?: boolean;
  newActiveId?: string;
  switchedToEmpty?: boolean;
}

export interface WorkspaceImportResult {
  ok: boolean;
  canceled?: boolean;
  workspace?: WorkspaceEntry;
  fileCount?: number;
  error?: string;
}

/**
 * Choose which workspace becomes active after `deletedId` is removed. When the
 * deleted workspace was the active one we move to the entry that now occupies
 * its slot — its next sibling — and fall back to the new last entry when the
 * last workspace was deleted. This mirrors tab-close behaviour instead of
 * always jumping back to the first workspace.
 */
export const selectActiveAfterDeletion = (
  workspaces: WorkspaceEntry[],
  deletedId: string,
  currentActiveId: string,
): { newActiveId: string; switchedActive: boolean } => {
  const remaining = workspaces.filter((w) => w.id !== deletedId);
  if (currentActiveId !== deletedId || remaining.length === 0) {
    return { newActiveId: currentActiveId, switchedActive: false };
  }
  const deletedIndex = workspaces.findIndex((w) => w.id === deletedId);
  const adjacentIndex = Math.min(Math.max(deletedIndex, 0), remaining.length - 1);
  return { newActiveId: remaining[adjacentIndex].id, switchedActive: true };
};

/** Drag payload for a sidebar workspace row: the workspace id. */
export const WORKSPACE_DRAG_TYPE = 'application/x-workspace-id';

const RECENT_WORKSPACES_KEY = 'pulse-canvas.recent-workspaces';
const RECENT_WORKSPACE_TIMESTAMPS_KEY = 'pulse-canvas.recent-workspace-timestamps';
const RECENT_LIMIT = 20;
const recentWorkspaceListeners = new Set<() => void>();

/** Workspace ids, most recently opened first. Best-effort local storage. */
export const readRecentWorkspaceIds = (): string[] => {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(RECENT_WORKSPACES_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
};

/** Last-visited timestamps (epoch ms) keyed by workspace id. */
export const readRecentWorkspaceTimestamps = (): Record<string, number> => {
  try {
    const raw = window.localStorage.getItem(RECENT_WORKSPACE_TIMESTAMPS_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const timestamps: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        timestamps[key] = value;
      }
    }
    return timestamps;
  } catch {
    return {};
  }
};

export const subscribeRecentWorkspaces = (listener: () => void): (() => void) => {
  recentWorkspaceListeners.add(listener);
  return () => {
    recentWorkspaceListeners.delete(listener);
  };
};

export const recordRecentWorkspace = (id: string): void => {
  if (!id) return;
  const ids = [id, ...readRecentWorkspaceIds().filter((existing) => existing !== id)].slice(0, RECENT_LIMIT);
  const timestamps = { ...readRecentWorkspaceTimestamps(), [id]: Date.now() };
  try {
    window.localStorage.setItem(RECENT_WORKSPACES_KEY, JSON.stringify(ids));
    window.localStorage.setItem(RECENT_WORKSPACE_TIMESTAMPS_KEY, JSON.stringify(timestamps));
  } catch {
    // Recency is best-effort only.
  }
  for (const listener of recentWorkspaceListeners) listener();
};
