import { parseInviteInput, saveWebHostCredentials, verifyWebHostCredentials } from './authGate';
import './mobile/deviceSwitcher.css';
import {
  WEB_HOST_OWNED_HOSTS_KEY,
  WEB_HOST_PRIMARY_KEY,
  normalizeEndpoint,
  type WebHostAuthSession,
  type WebHostOwnedDevice,
  type WebHostSavedWorkspace,
  type WebHostStoredCredentials,
} from './types';
import { readSavedWebWorkspaces, upsertSavedWebWorkspace } from './webWorkspaceList';

const MAX_OWNED_HOSTS = 12;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function formatPrimaryHostLabel(endpoint: string): string {
  try {
    return new URL(normalizeEndpoint(endpoint)).host;
  } catch {
    return endpoint;
  }
}

export function readPrimaryHost(): WebHostStoredCredentials | null {
  try {
    const raw = window.localStorage.getItem(WEB_HOST_PRIMARY_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<WebHostStoredCredentials>;
    if (typeof parsed.token !== 'string' || !parsed.token.trim()) return null;
    return {
      endpoint: normalizeEndpoint(typeof parsed.endpoint === 'string' ? parsed.endpoint : ''),
      token: parsed.token.trim(),
      ...(typeof parsed.senderName === 'string' && parsed.senderName.trim()
        ? { senderName: parsed.senderName.trim() }
        : {}),
    };
  } catch {
    return null;
  }
}

function writeOwnedHosts(hosts: WebHostOwnedDevice[]): void {
  try {
    window.localStorage.setItem(WEB_HOST_OWNED_HOSTS_KEY, JSON.stringify(hosts.slice(0, MAX_OWNED_HOSTS)));
  } catch {
    // Ignore storage quota / private mode errors.
  }
}

export function readOwnedHosts(): WebHostOwnedDevice[] {
  const list: WebHostOwnedDevice[] = [];
  const seen = new Set<string>();
  const push = (entry: Partial<WebHostOwnedDevice> | null | undefined) => {
    if (!entry || typeof entry.token !== 'string' || !entry.token.trim()) return;
    const endpoint = normalizeEndpoint(typeof entry.endpoint === 'string' ? entry.endpoint : '');
    if (seen.has(endpoint)) return;
    seen.add(endpoint);
    list.push({
      endpoint,
      token: entry.token.trim(),
      ...(typeof entry.label === 'string' && entry.label.trim() ? { label: entry.label.trim() } : {}),
      ...(typeof entry.senderName === 'string' && entry.senderName.trim()
        ? { senderName: entry.senderName.trim() }
        : {}),
      ...(typeof entry.lastUsedAt === 'number' ? { lastUsedAt: entry.lastUsedAt } : {}),
    });
  };
  try {
    const raw = window.localStorage.getItem(WEB_HOST_OWNED_HOSTS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) push(item as Partial<WebHostOwnedDevice>);
      }
    }
  } catch {
    // Ignore corrupt localStorage entries.
  }
  const primary = readPrimaryHost();
  if (primary) push(primary);
  return list;
}

export function upsertOwnedHost(device: WebHostOwnedDevice): WebHostOwnedDevice[] {
  const endpoint = normalizeEndpoint(device.endpoint);
  const token = device.token.trim();
  if (!token) return readOwnedHosts();
  const existing = readOwnedHosts();
  const prev = existing.find((item) => normalizeEndpoint(item.endpoint) === endpoint);
  const nextItem: WebHostOwnedDevice = {
    endpoint,
    token,
    ...(device.label?.trim() ? { label: device.label.trim() } : prev?.label ? { label: prev.label } : {}),
    ...(device.senderName?.trim()
      ? { senderName: device.senderName.trim() }
      : prev?.senderName
        ? { senderName: prev.senderName }
        : {}),
    lastUsedAt: device.lastUsedAt ?? Date.now(),
  };
  const next = [nextItem, ...existing.filter((item) => normalizeEndpoint(item.endpoint) !== endpoint)];
  writeOwnedHosts(next);
  return next;
}

export function removeOwnedHost(endpoint: string): WebHostOwnedDevice[] {
  const target = normalizeEndpoint(endpoint);
  const next = readOwnedHosts().filter((item) => normalizeEndpoint(item.endpoint) !== target);
  writeOwnedHosts(next);
  const primary = readPrimaryHost();
  if (primary && normalizeEndpoint(primary.endpoint) === target) {
    if (next[0]) {
      savePrimaryHost(next[0]);
    } else {
      clearPrimaryHost();
    }
  }
  return next;
}

export function savePrimaryHost(creds: WebHostStoredCredentials & { label?: string }): void {
  const normalized = {
    endpoint: normalizeEndpoint(creds.endpoint),
    token: creds.token.trim(),
    ...(creds.senderName?.trim() ? { senderName: creds.senderName.trim() } : {}),
  };
  try {
    window.localStorage.setItem(WEB_HOST_PRIMARY_KEY, JSON.stringify(normalized));
  } catch {
    // Ignore storage quota / private mode errors.
  }
  upsertOwnedHost({
    ...normalized,
    ...(creds.label?.trim() ? { label: creds.label.trim() } : {}),
  });
}

export function clearPrimaryHost(): void {
  try {
    window.localStorage.removeItem(WEB_HOST_PRIMARY_KEY);
  } catch {
    // Ignore storage errors.
  }
}

function isSameCredential(
  a: Pick<WebHostStoredCredentials, 'endpoint' | 'token'>,
  b: Pick<WebHostStoredCredentials, 'endpoint' | 'token'>,
): boolean {
  return normalizeEndpoint(a.endpoint) === normalizeEndpoint(b.endpoint) && a.token.trim() === b.token.trim();
}

/**
 * Sync external/shared mounted workspaces with the primary VPS (`/v1/web-mounts`).
 * Local external shares not yet on the primary VPS are merged and pushed up so
 * binding a primary host promotes existing guest shares to cross-device cloud sync.
 */
export async function syncPrimaryHostMounts(
  primaryOverride?: WebHostStoredCredentials | null,
): Promise<WebHostSavedWorkspace[]> {
  const primary = primaryOverride ?? readPrimaryHost();
  if (!primary) return readSavedWebWorkspaces();

  const endpoint = normalizeEndpoint(primary.endpoint);
  try {
    const res = await fetch(`${endpoint}/v1/web-mounts`, {
      headers: { Authorization: `Bearer ${primary.token}` },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return readSavedWebWorkspaces();
    const data = (await res.json()) as { ok?: boolean; mounts?: WebHostSavedWorkspace[] };
    const cloudMounts = Array.isArray(data.mounts) ? data.mounts : [];
    const cloudIds = new Set(cloudMounts.map((m) => m.workspaceId));

    for (const mount of cloudMounts) {
      if (mount?.workspaceId && mount?.endpoint && mount?.token) {
        upsertSavedWebWorkspace(mount);
      }
    }

    const mergedExternal = readSavedWebWorkspaces().filter((w) => !isSameCredential(w, primary));
    const hasNewLocal = mergedExternal.some((w) => !cloudIds.has(w.workspaceId));
    if (hasNewLocal) {
      void fetch(`${endpoint}/v1/web-mounts`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${primary.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ mounts: mergedExternal }),
        signal: AbortSignal.timeout(5_000),
      }).catch(() => undefined);
    }
    return readSavedWebWorkspaces();
  } catch {
    return readSavedWebWorkspaces();
  }
}

/** Fire-and-forget cloud upsert when a share workspace is mounted while a primary host is bound. */
export function pushMountToPrimaryHost(entry: WebHostSavedWorkspace): void {
  const primary = readPrimaryHost();
  if (!primary || isSameCredential(entry, primary)) return;
  const endpoint = normalizeEndpoint(primary.endpoint);
  void fetch(`${endpoint}/v1/web-mounts`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${primary.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ mount: entry }),
    signal: AbortSignal.timeout(5_000),
  }).catch(() => undefined);
}

/** Fire-and-forget cloud removal when a mounted share workspace is removed while a primary host is bound. */
export function deleteMountFromPrimaryHost(workspaceId: string): void {
  const primary = readPrimaryHost();
  if (!primary || !workspaceId.trim()) return;
  const endpoint = normalizeEndpoint(primary.endpoint);
  void fetch(`${endpoint}/v1/web-mounts/${encodeURIComponent(workspaceId.trim())}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${primary.token}` },
    signal: AbortSignal.timeout(5_000),
  }).catch(() => undefined);
}

/** Render the compact Single Primary Host status bar for the mobile H5 drawer. */
export function renderPrimaryHostDrawerHtml(
  session: Pick<WebHostAuthSession, 'endpoint' | 'token' | 'role' | 'workspaceId'>,
  agentLanguage?: 'en' | 'zh',
): string {
  const en = agentLanguage === 'en';
  const device = en ? 'Primary' : agentLanguage ? '主设备' : '主主机';
  const primary = readPrimaryHost();
  const owned = readOwnedHosts();
  if (primary) {
    const activeOwned =
      owned.find((item) => isSameCredential(item, primary)) ??
      owned.find((item) => isSameCredential(item, session)) ??
      primary;
    const hostLabel =
      ('label' in activeOwned && activeOwned.label) || formatPrimaryHostLabel(activeOwned.endpoint);
    const onPrimaryAdmin =
      session.role === 'admin' && !session.workspaceId && isSameCredential(session, primary);
    return `
      <div class="pulse-h5-device-bar">
        <button type="button" class="pulse-h5-device-pill" data-drawer-switch-host aria-label="${en ? 'Manage primary device' : `管理${device}`}">
          <span class="pulse-h5-device-pill__main">
            <span class="pulse-h5-dot"></span>
            <span class="pulse-h5-device-pill__label">${device} · ${escapeHtml(hostLabel)}</span>
          </span>
          <span class="pulse-h5-device-pill__meta"><span>${en ? 'Manage' : '管理'}</span></span>
        </button>
      </div>
      ${
        !onPrimaryAdmin
          ? `<div class="pulse-h5-device-return-row"><button type="button" class="pulse-h5-primary-btn is-accent" data-drawer-return-primary>${en ? 'Return to primary device' : '回到主机器'}</button></div>`
          : ''
      }`;
  }
  return `
    <div class="pulse-h5-device-bar">
      <button type="button" class="pulse-h5-device-pill is-unbound" data-drawer-bind-primary>
        <span class="pulse-h5-device-pill__main">
          <span class="pulse-h5-device-pill__label">${en ? 'No primary device' : '独立模式（未绑主机器）'}</span>
        </span>
        <span class="pulse-h5-device-pill__meta"><span>${en ? 'Bind' : '绑定'}</span></span>
      </button>
    </div>`;
}

/** Open a clean bottom sheet for adding/binding an owned Mac or VPS (via pairing link, camera QR scan, or token). */
export function openBindPrimaryHostSheet(
  verify: (creds: WebHostStoredCredentials) => Promise<{ ok: true; session: WebHostAuthSession } | { ok: false; error: string }>,
  parseInput: (raw: string) => { endpoint?: string; token: string },
  saveActiveCreds: (creds: WebHostStoredCredentials) => void,
  onToast: (msg: string) => void,
): void {
  void import('./mobile/views/H5BindPrimarySheet').then(({ mountBindPrimaryHostSheet }) => {
    mountBindPrimaryHostSheet({
      verify,
      parseInput,
      savePrimaryHost,
      saveActiveCreds,
      syncPrimaryHostMounts,
      onToast,
    });
  });
}

/** Handle device-switcher / bind / return / unbind actions from the mobile drawer. */
export function handlePrimaryHostDrawerAction(
  action: 'bind' | 'return' | 'unbind' | 'switch',
  onToast: (msg: string) => void,
  session?: Pick<WebHostAuthSession, 'endpoint' | 'token' | 'role' | 'workspaceId'>,
): void {
  if (action === 'switch' && session) {
    void import('./mobile/deviceSwitcherSheet').then(({ openDeviceSwitcherSheet }) => {
      openDeviceSwitcherSheet({
        session,
        readOwnedHosts,
        readPrimaryHost,
        savePrimaryHost,
        clearPrimaryHost,
        removeOwnedHost,
        saveActiveCreds: saveWebHostCredentials,
        formatLabel: formatPrimaryHostLabel,
        isSameCred: isSameCredential,
        onAddDevice: () =>
          openBindPrimaryHostSheet(
            verifyWebHostCredentials,
            parseInviteInput,
            saveWebHostCredentials,
            onToast,
          ),
        onToast,
      });
    });
    return;
  }
  if (action === 'bind') {
    openBindPrimaryHostSheet(verifyWebHostCredentials, parseInviteInput, saveWebHostCredentials, onToast);
    return;
  }
  if (action === 'return') {
    const primary = readPrimaryHost();
    if (!primary) return;
    saveWebHostCredentials(primary);
    window.location.reload();
    return;
  }
  clearPrimaryHost();
  const en = typeof document !== 'undefined' && document.documentElement.lang.toLowerCase().startsWith('en');
  onToast(
    en
      ? 'Primary device unbound; mounted shared workspaces remain saved locally'
      : '已解绑主机器，已挂载的共享工作区仍保留在本机',
  );
}
