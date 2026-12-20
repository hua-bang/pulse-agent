import { saveWebHostCredentials } from './authGate';
import { deleteMountFromPrimaryHost } from './primaryHost';
import {
  WEB_HOST_ACTIVE_WS_KEY,
  WEB_HOST_PENDING_NAV_KEY,
  WEB_HOST_WORKSPACES_KEY,
  normalizeEndpoint,
  type WebHostAuthSession,
  type WebHostPendingNav,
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

export function webConversationConnection(session: WebHostAuthSession, workspaceId?: string) {
  if (workspaceId && workspaceId !== '__global_chat__' && workspaceId !== session.workspaceId) {
    const saved = readSavedWebWorkspaces().find(entry => entry.workspaceId === workspaceId);
    if (saved) return { endpoint: saved.endpoint, token: saved.token };
  }
  return { endpoint: session.endpoint, token: session.token };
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

import {
  listDaemonWorkspaces,
  parseFolders,
  persistDaemonWorkspaceNames,
  type DaemonWorkspaceEntry,
  type DaemonWorkspaceListing,
  type WebWorkspaceFolder,
} from './manifest/daemonManifest';

export { listDaemonWorkspaces, persistDaemonWorkspaceNames };
export type { DaemonWorkspaceEntry, DaemonWorkspaceListing, WebWorkspaceFolder };

interface ManifestEntry {
  id?: string;
  name?: string;
  folderId?: string;
  icon?: unknown;
  rootFolder?: string;
}

export interface WebWorkspaceManifest {
  workspaces: Array<{ id: string; name: string; folderId?: string; icon?: unknown; rootFolder?: string }>;
  folders?: WebWorkspaceFolder[];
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

export function writePendingWebNav(nav: WebHostPendingNav): void {
  try {
    window.sessionStorage.setItem(WEB_HOST_PENDING_NAV_KEY, JSON.stringify(nav));
  } catch {
    // Ignore storage errors.
  }
}

export function consumePendingWebNav(): WebHostPendingNav | null {
  try {
    const raw = window.sessionStorage.getItem(WEB_HOST_PENDING_NAV_KEY);
    if (!raw) return null;
    window.sessionStorage.removeItem(WEB_HOST_PENDING_NAV_KEY);
    const parsed = JSON.parse(raw) as Partial<WebHostPendingNav> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    const workspaceId = typeof parsed.workspaceId === 'string' ? parsed.workspaceId.trim() : '';
    if (!workspaceId || parsed.chatScope !== 'workspace') return null;
    const tab = parsed.tab === 'chat' || parsed.tab === 'cards' || parsed.tab === 'canvas' ? parsed.tab : undefined;
    return { workspaceId, chatScope: 'workspace', ...(tab ? { tab } : {}) };
  } catch {
    return null;
  }
}

export function createWebWorkspaceList(
  session: WebHostAuthSession,
  listDaemonEntries: () => Promise<Array<string | DaemonWorkspaceEntry> | DaemonWorkspaceListing>,
  persistManifest?: (
    entries: Array<{ id: string; name: string; folderId?: string; icon?: unknown; rootFolder?: string }>,
    folders?: WebWorkspaceFolder[],
  ) => Promise<void>,
) {
  const sessionEndpoint = normalizeEndpoint(session.endpoint);
  const isAdmin = session.role === 'admin' && !session.workspaceId;
  let switchingSession = false;
  let ownIds = new Set<string>(session.workspaceId ? [session.workspaceId] : []);
  const daemonMeta = new Map<string, { name?: string; folderId?: string; icon?: unknown; rootFolder?: string }>();
  let daemonFolders: WebWorkspaceFolder[] = [];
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
    const currentTab =
      typeof document !== 'undefined' ? document.documentElement.dataset.pulseH5Tab : undefined;
    writePendingWebNav({
      workspaceId: saved.workspaceId,
      chatScope: 'workspace',
      ...(currentTab === 'chat' || currentTab === 'cards' || currentTab === 'canvas'
        ? { tab: currentTab }
        : {}),
    });
    if (typeof window !== 'undefined' && typeof window.location?.reload === 'function') {
      window.location.reload();
    }
  }

  function rememberWorkspaceMetadata(entries: ManifestEntry[], folders?: WebWorkspaceFolder[]): void {
    const savedById = new Map(readSavedWebWorkspaces().map((item) => [item.workspaceId, item]));
    const ownEntries: Array<{ id: string; name: string; folderId?: string; icon?: unknown; rootFolder?: string }> = [];
    for (const entry of entries) {
      if (!entry.id || otherSignIn(entry.id)) continue;
      const name = entry.name?.trim() || entry.id;
      const folderId = typeof entry.folderId === 'string' && entry.folderId.trim() ? entry.folderId.trim() : undefined;
      const rootFolder =
        (typeof entry.rootFolder === 'string' && entry.rootFolder.trim() ? entry.rootFolder.trim() : undefined) ??
        daemonMeta.get(entry.id)?.rootFolder;
      ownEntries.push({
        id: entry.id,
        name,
        ...(folderId ? { folderId } : {}),
        ...(entry.icon !== undefined ? { icon: entry.icon } : {}),
        ...(rootFolder ? { rootFolder } : {}),
      });
      daemonMeta.set(entry.id, {
        ...(name !== entry.id ? { name } : {}),
        ...(folderId ? { folderId } : {}),
        ...(entry.icon !== undefined ? { icon: entry.icon } : {}),
        ...(rootFolder ? { rootFolder } : {}),
      });
      if (name !== entry.id && savedById.get(entry.id)?.workspaceName !== name) {
        upsertSavedWebWorkspace({
          workspaceId: entry.id,
          workspaceName: name,
          endpoint: session.endpoint,
          token: session.token,
          senderName: session.senderName,
        });
      }
    }
    if (folders !== undefined) daemonFolders = folders;
    if (isAdmin && persistManifest && (ownEntries.length > 0 || folders !== undefined)) {
      void persistManifest(ownEntries, folders);
    }
  }

  async function listOwnIds(): Promise<string[]> {
    if (session.workspaceId) return [session.workspaceId];
    const result = await listDaemonEntries();
    const rawEntries = Array.isArray(result) ? result : result.entries;
    if (!Array.isArray(result) && result.folders) {
      daemonFolders = result.folders;
    }
    const ids: string[] = [];
    for (const item of rawEntries) {
      const id = typeof item === 'string' ? item : item.id;
      if (!ids.includes(id)) ids.push(id);
      if (typeof item !== 'string') {
        const name = item.name?.trim();
        daemonMeta.set(id, {
          ...(name && name !== id ? { name } : {}),
          ...(item.folderId ? { folderId: item.folderId } : {}),
          ...(item.icon !== undefined ? { icon: item.icon } : {}),
          ...(item.rootFolder ? { rootFolder: item.rootFolder } : {}),
        });
      }
    }
    for (const id of createdIds) {
      if (!ids.includes(id)) ids.push(id);
    }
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
      const remote = daemonMeta.get(wsId);
      const name =
        wsId === session.workspaceId
          ? session.workspaceName || saved?.workspaceName || remote?.name || session.shareLabel || saved?.shareLabel || wsId
          : saved?.workspaceName || remote?.name || saved?.shareLabel || wsId;
      return {
        id: wsId,
        name,
        ...(remote?.folderId ? { folderId: remote.folderId } : {}),
        ...(remote?.icon !== undefined ? { icon: remote.icon } : {}),
        ...(remote?.rootFolder ? { rootFolder: remote.rootFolder } : {}),
      };
    });
    const storedActive = readStoredActiveWorkspace();
    const activeId =
      session.workspaceId ??
      (storedActive && ownIds.has(storedActive) ? storedActive : undefined) ??
      ids.find((wsId) => ownIds.has(wsId)) ??
      'default';
    return {
      workspaces,
      ...(daemonFolders.length > 0 ? { folders: daemonFolders } : {}),
      activeId,
    };
  }

  function saveManifest(data: { activeId?: string; workspaces?: ManifestEntry[]; folders?: unknown } | null): {
    activeId?: string;
    switching: boolean;
  } {
    const entries = Array.isArray(data?.workspaces) ? data.workspaces : [];
    const folders = Array.isArray(data?.folders) ? parseFolders(data.folders) : undefined;
    if (isAdmin) {
      for (const entry of entries) {
        if (entry.id && !ownIds.has(entry.id) && !otherSignIn(entry.id)) {
          createdIds.add(entry.id);
          ownIds.add(entry.id);
        }
      }
    }
    rememberWorkspaceMetadata(entries, folders);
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
