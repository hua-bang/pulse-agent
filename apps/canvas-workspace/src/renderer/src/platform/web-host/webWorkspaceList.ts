import { saveWebHostCredentials } from './authGate';
import { deleteMountFromPrimaryHost } from './primaryHost';
import {
  WEB_HOST_ACTIVE_WS_KEY,
  WEB_HOST_WORKSPACES_KEY,
  normalizeEndpoint,
  type WebHostAuthSession,
  type WebHostSavedWorkspace,
  type WebHostStoredCredentials,
} from './types';

export function readSavedWebWorkspaces(): WebHostSavedWorkspace[] {
  try {
    const raw = window.localStorage.getItem(WEB_HOST_WORKSPACES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const list: WebHostSavedWorkspace[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as Partial<WebHostSavedWorkspace>;
      const workspaceId = typeof entry.workspaceId === 'string' ? entry.workspaceId.trim() : '';
      const token = typeof entry.token === 'string' ? entry.token.trim() : '';
      const endpoint = typeof entry.endpoint === 'string' ? entry.endpoint.trim() : '';
      if (!workspaceId || !token || !endpoint) continue;
      list.push({
        workspaceId,
        endpoint: normalizeEndpoint(endpoint),
        token,
        ...(typeof entry.workspaceName === 'string' && entry.workspaceName.trim()
          ? { workspaceName: entry.workspaceName.trim() }
          : {}),
        ...(typeof entry.shareLabel === 'string' && entry.shareLabel.trim()
          ? { shareLabel: entry.shareLabel.trim() }
          : {}),
        ...(typeof entry.senderName === 'string' && entry.senderName.trim()
          ? { senderName: entry.senderName.trim() }
          : {}),
      });
    }
    return list;
  } catch {
    return [];
  }
}

function writeSavedWebWorkspaces(list: WebHostSavedWorkspace[]): void {
  try {
    window.localStorage.setItem(WEB_HOST_WORKSPACES_KEY, JSON.stringify(list));
  } catch {
    // Ignore storage quota / private mode errors.
  }
}

export function upsertSavedWebWorkspace(entry: WebHostSavedWorkspace): WebHostSavedWorkspace[] {
  const workspaceId = entry.workspaceId.trim();
  const token = entry.token.trim();
  const endpoint = normalizeEndpoint(entry.endpoint);
  if (!workspaceId || !token) return readSavedWebWorkspaces();
  const existing = readSavedWebWorkspaces();
  const prev = existing.find((item) => item.workspaceId === workspaceId);
  const merged: WebHostSavedWorkspace = {
    workspaceId,
    endpoint,
    token,
    ...(entry.workspaceName || prev?.workspaceName
      ? { workspaceName: entry.workspaceName || prev?.workspaceName }
      : {}),
    ...(entry.shareLabel || prev?.shareLabel
      ? { shareLabel: entry.shareLabel || prev?.shareLabel }
      : {}),
    ...(entry.senderName || prev?.senderName
      ? { senderName: entry.senderName || prev?.senderName }
      : {}),
  };
  const next = existing.some((item) => item.workspaceId === workspaceId)
    ? existing.map((item) => (item.workspaceId === workspaceId ? merged : item))
    : [...existing, merged];
  writeSavedWebWorkspaces(next);
  return next;
}

/**
 * Makes the saved entries of one credential match what it can read now. An
 * admin sign-in uses this, so its workspaces stay listed after a share join.
 */
export function syncSavedWorkspacesForCredential(
  creds: Pick<WebHostStoredCredentials, 'endpoint' | 'token' | 'senderName'>,
  workspaceIds: string[],
): void {
  const endpoint = normalizeEndpoint(creds.endpoint);
  const existing = readSavedWebWorkspaces();
  const byId = new Map(existing.map((item) => [item.workspaceId, item]));
  const others = existing.filter(
    (item) =>
      !(item.endpoint === endpoint && item.token === creds.token) && !workspaceIds.includes(item.workspaceId),
  );
  const own = workspaceIds.map((workspaceId) => ({
    ...byId.get(workspaceId),
    workspaceId,
    endpoint,
    token: creds.token,
    ...(creds.senderName ? { senderName: creds.senderName } : {}),
  }));
  writeSavedWebWorkspaces([...own, ...others]);
}

export function removeSavedWebWorkspace(workspaceId: string): WebHostSavedWorkspace[] {
  const next = readSavedWebWorkspaces().filter((item) => item.workspaceId !== workspaceId);
  writeSavedWebWorkspaces(next);
  deleteMountFromPrimaryHost(workspaceId);
  return next;
}

interface ManifestEntry {
  id?: string;
  name?: string;
}

export interface WebWorkspaceManifest {
  workspaces: Array<{ id: string; name: string }>;
  activeId: string;
}

function readStoredActiveWorkspace(): string | undefined {
  try {
    return window.localStorage.getItem(WEB_HOST_ACTIVE_WS_KEY)?.trim() || undefined;
  } catch {
    return undefined;
  }
}

function writeStoredActiveWorkspace(id: string | undefined): void {
  if (!id) return;
  try {
    window.localStorage.setItem(WEB_HOST_ACTIVE_WS_KEY, id);
  } catch {
    // Ignore storage errors.
  }
}

/**
 * The Web workspace list. It holds what the current sign-in reads plus the
 * workspaces of other saved sign-ins. Only an explicit selection (a manifest
 * save) switches to another sign-in; reads never do.
 */
export function createWebWorkspaceList(session: WebHostAuthSession, listDaemonIds: () => Promise<string[]>) {
  const sessionEndpoint = normalizeEndpoint(session.endpoint);
  const isAdmin = session.role === 'admin' && !session.workspaceId;
  let switchingSession = false;
  /** Workspaces this sign-in reads itself; filled by each list call. */
  let ownIds = new Set<string>(session.workspaceId ? [session.workspaceId] : []);
  /**
   * Workspaces an admin created on this page. The daemon lists a workspace
   * only after its first canvas save, so keep these listed until then.
   */
  const createdIds = new Set<string>();

  function otherSignIn(workspaceId: string): WebHostSavedWorkspace | undefined {
    if (ownIds.has(workspaceId)) return undefined;
    const saved = readSavedWebWorkspaces().find((item) => item.workspaceId === workspaceId);
    if (!saved) return undefined;
    if (normalizeEndpoint(saved.endpoint) === sessionEndpoint && saved.token === session.token) {
      return undefined;
    }
    return saved;
  }

  function switchToSavedWorkspace(saved: WebHostSavedWorkspace): void {
    if (switchingSession) return;
    switchingSession = true;
    saveWebHostCredentials({
      endpoint: saved.endpoint,
      token: saved.token,
      ...(saved.senderName || session.senderName ? { senderName: saved.senderName || session.senderName } : {}),
      ...(saved.workspaceName ? { workspaceName: saved.workspaceName } : {}),
    });
    writeStoredActiveWorkspace(saved.workspaceId);
    if (typeof window !== 'undefined' && typeof window.location?.reload === 'function') {
      window.location.reload();
    }
  }

  /**
   * The daemon stores canvases, not names. Web keeps the names the user gave
   * its own workspaces, so a new or renamed workspace keeps its name on reload.
   */
  function rememberWorkspaceNames(entries: ManifestEntry[]): void {
    const savedById = new Map(readSavedWebWorkspaces().map((item) => [item.workspaceId, item]));
    for (const entry of entries) {
      const name = entry.name?.trim();
      if (!entry.id || !name || name === entry.id || otherSignIn(entry.id)) continue;
      if (savedById.get(entry.id)?.workspaceName === name) continue;
      upsertSavedWebWorkspace({
        workspaceId: entry.id,
        workspaceName: name,
        endpoint: session.endpoint,
        token: session.token,
        senderName: session.senderName,
      });
    }
  }

  async function listOwnIds(): Promise<string[]> {
    if (session.workspaceId) return [session.workspaceId];
    const ids = await listDaemonIds();
    for (const id of createdIds) {
      if (!ids.includes(id)) ids.push(id);
    }
    // An admin session carries no workspace of its own, so record what it
    // reads. A later share sign-in still lists these and can switch back.
    syncSavedWorkspacesForCredential(session, ids);
    return ids;
  }

  async function list(): Promise<string[]> {
    const own = await listOwnIds();
    ownIds = new Set(own);
    const ids = [...own];
    for (const item of readSavedWebWorkspaces()) {
      if (!ids.includes(item.workspaceId)) ids.push(item.workspaceId);
    }
    return ids;
  }

  async function manifest(): Promise<WebWorkspaceManifest> {
    const ids = await list();
    const savedById = new Map(readSavedWebWorkspaces().map((item) => [item.workspaceId, item]));
    const workspaces = ids.map((wsId) => {
      const saved = savedById.get(wsId);
      const name =
        wsId === session.workspaceId
          ? session.workspaceName || saved?.workspaceName || session.shareLabel || saved?.shareLabel || wsId
          : saved?.workspaceName || saved?.shareLabel || wsId;
      return { id: wsId, name };
    });
    const storedActive = readStoredActiveWorkspace();
    // Boot opens a workspace this sign-in reads, so it never switches sign-ins.
    const activeId =
      session.workspaceId ??
      (storedActive && ownIds.has(storedActive) ? storedActive : undefined) ??
      ids.find((wsId) => ownIds.has(wsId)) ??
      'default';
    return { workspaces, activeId };
  }

  /**
   * Applies a manifest save from the app. Returns the workspace to follow, or
   * `switching` when the selection belongs to another sign-in and the page reloads.
   */
  function saveManifest(data: { activeId?: string; workspaces?: ManifestEntry[] } | null): {
    activeId?: string;
    switching: boolean;
  } {
    const entries = Array.isArray(data?.workspaces) ? data.workspaces : [];
    if (isAdmin) {
      for (const entry of entries) {
        if (entry.id && !ownIds.has(entry.id) && !otherSignIn(entry.id)) {
          createdIds.add(entry.id);
          ownIds.add(entry.id);
        }
      }
    }
    rememberWorkspaceNames(entries);
    const activeId = data?.activeId;
    const other = activeId ? otherSignIn(activeId) : undefined;
    if (other) {
      switchToSavedWorkspace(other);
      return { switching: true };
    }
    writeStoredActiveWorkspace(activeId);
    return { activeId, switching: false };
  }

  return { list, manifest, otherSignIn, saveManifest, initialActiveId: readStoredActiveWorkspace };
}
