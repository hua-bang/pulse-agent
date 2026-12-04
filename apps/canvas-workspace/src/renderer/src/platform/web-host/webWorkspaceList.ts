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

export interface DaemonWorkspaceEntry {
  id: string;
  name?: string;
}

type DaemonCanvasStorage = Pick<import('@pulse-coder/storage').PulseStorage, 'canvas'>;

/**
 * Discover all workspaces on the VPS along with any stored human-readable names
 * from `__workspaces__` manifest metadata, per-canvas metadata, and `/v1/shares` labels.
 */
export async function listDaemonWorkspaces(
  getStorage: () => Promise<DaemonCanvasStorage>,
  session: Pick<WebHostAuthSession, 'endpoint' | 'token' | 'role' | 'workspaceId'>,
): Promise<DaemonWorkspaceEntry[]> {
  const storage = await getStorage();
  const names = new Map<string, string>();
  const ids: string[] = [];

  // 1. Read saved workspace names from VPS `__workspaces__` manifest if present.
  try {
    const manifestSnap = await storage.canvas.read('__workspaces__');
    const rawList = manifestSnap?.metadata?.workspaces;
    if (Array.isArray(rawList)) {
      for (const entry of rawList) {
        if (!entry || typeof entry !== 'object') continue;
        const rec = entry as { id?: unknown; name?: unknown };
        const id = typeof rec.id === 'string' ? rec.id.trim() : '';
        const name = typeof rec.name === 'string' ? rec.name.trim() : '';
        if (id && name && name !== id) names.set(id, name);
      }
    }
  } catch {
    // Manifest is optional on older daemons.
  }

  // 2. Paginate all canvases on the VPS and extract any metadata.name/title.
  let cursor: string | undefined;
  do {
    const page = await storage.canvas.list({ cursor, limit: 200 });
    for (const item of page.items) {
      if (item.workspaceId.startsWith('__')) continue;
      if (!ids.includes(item.workspaceId)) ids.push(item.workspaceId);
      const metaName =
        (typeof item.metadata?.name === 'string' && item.metadata.name.trim()) ||
        (typeof item.metadata?.title === 'string' && item.metadata.title.trim()) ||
        '';
      if (metaName && metaName !== item.workspaceId && !names.has(item.workspaceId)) {
        names.set(item.workspaceId, metaName);
      }
    }
    cursor = page.nextCursor;
  } while (cursor);

  // 3. Fall back to share labels on admin sessions for workspaces that have share links.
  if (session.role === 'admin' && !session.workspaceId && ids.some((id) => !names.has(id))) {
    try {
      const res = await fetch(`${normalizeEndpoint(session.endpoint)}/v1/shares`, {
        headers: { Authorization: `Bearer ${session.token}` },
        signal: AbortSignal.timeout(4_000),
      });
      if (res.ok) {
        const data = (await res.json()) as { shares?: Array<{ workspaceId?: string; label?: string }> };
        for (const share of data.shares ?? []) {
          const id = share.workspaceId?.trim() ?? '';
          const label = share.label?.trim() ?? '';
          if (id && label && label !== id && !names.has(id)) {
            names.set(id, label);
          }
        }
      }
    } catch {
      // Non-fatal fallback.
    }
  }

  return ids.map((id) => ({ id, ...(names.get(id) ? { name: names.get(id) } : {}) }));
}

/** Persist admin-owned workspace display names to VPS `__workspaces__` so all browsers see them. */
export async function persistDaemonWorkspaceNames(
  getStorage: () => Promise<DaemonCanvasStorage>,
  entries: ReadonlyArray<{ id: string; name: string }>,
): Promise<void> {
  const valid = entries.filter((e) => e.id && e.name && e.name !== e.id);
  if (valid.length === 0) return;
  try {
    const storage = await getStorage();
    if (!storage.canvas.commit) return;
    const existing = await storage.canvas.read('__workspaces__');
    const prevList = Array.isArray(existing?.metadata?.workspaces)
      ? (existing.metadata.workspaces as Array<{ id?: string; name?: string }>)
      : [];
    const byId = new Map<string, string>();
    for (const item of prevList) {
      if (typeof item?.id === 'string' && typeof item?.name === 'string' && item.name.trim()) {
        byId.set(item.id, item.name.trim());
      }
    }
    let changed = false;
    for (const { id, name } of valid) {
      if (byId.get(id) !== name) {
        byId.set(id, name);
        changed = true;
      }
    }
    if (!changed) return;
    const workspaces = Array.from(byId, ([id, name]) => ({ id, name }));
    await storage.canvas.commit({
      workspaceId: '__workspaces__',
      expectedRevision: existing?.revision ?? null,
      ...(existing?.generation ? { expectedGeneration: existing.generation } : {}),
      metadata: { ...(existing?.metadata ?? {}), version: 2, workspaces, updatedAt: Date.now() },
    });
  } catch {
    // Non-fatal: localStorage still retains the names locally.
  }
}

/**
 * The Web workspace list. It holds what the current sign-in reads plus the
 * workspaces of other saved sign-ins. Only an explicit selection (a manifest
 * save) switches to another sign-in; reads never do.
 */
export function createWebWorkspaceList(
  session: WebHostAuthSession,
  listDaemonEntries: () => Promise<Array<string | DaemonWorkspaceEntry>>,
  persistNames?: (entries: Array<{ id: string; name: string }>) => Promise<void>,
) {
  const sessionEndpoint = normalizeEndpoint(session.endpoint);
  const isAdmin = session.role === 'admin' && !session.workspaceId;
  let switchingSession = false;
  /** Workspaces this sign-in reads itself; filled by each list call. */
  let ownIds = new Set<string>(session.workspaceId ? [session.workspaceId] : []);
  /** Human-readable names discovered from the daemon for own workspaces. */
  const daemonNames = new Map<string, string>();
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
    const ownNamed: Array<{ id: string; name: string }> = [];
    for (const entry of entries) {
      const name = entry.name?.trim();
      if (!entry.id || !name || name === entry.id || otherSignIn(entry.id)) continue;
      ownNamed.push({ id: entry.id, name });
      daemonNames.set(entry.id, name);
      if (savedById.get(entry.id)?.workspaceName === name) continue;
      upsertSavedWebWorkspace({
        workspaceId: entry.id,
        workspaceName: name,
        endpoint: session.endpoint,
        token: session.token,
        senderName: session.senderName,
      });
    }
    if (isAdmin && persistNames && ownNamed.length > 0) {
      void persistNames(ownNamed);
    }
  }

  async function listOwnIds(): Promise<string[]> {
    if (session.workspaceId) return [session.workspaceId];
    const rawEntries = await listDaemonEntries();
    const ids: string[] = [];
    for (const item of rawEntries) {
      const id = typeof item === 'string' ? item : item.id;
      const name = typeof item === 'string' ? undefined : item.name?.trim();
      if (!ids.includes(id)) ids.push(id);
      if (name && name !== id) daemonNames.set(id, name);
    }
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
      const remoteName = daemonNames.get(wsId);
      const name =
        wsId === session.workspaceId
          ? session.workspaceName || saved?.workspaceName || remoteName || session.shareLabel || saved?.shareLabel || wsId
          : saved?.workspaceName || remoteName || saved?.shareLabel || wsId;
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
