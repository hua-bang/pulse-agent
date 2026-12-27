import type { RemoteVpsShareRole } from '../../../../shared/api/remote-vps';
import {
  WEB_HOST_STORAGE_KEY,
  getOrCreateWebClientId,
  normalizeEndpoint,
  type WebHostAuthSession,
  type WebHostStoredCredentials,
} from './types';
import {
  pushMountToPrimaryHost,
  readPrimaryHost,
  savePrimaryHost,
  syncPrimaryHostMounts,
} from './primaryHost';
import { exchangePairingCode, readPairingCodeFromUrl } from './pairing';
import { isEnglishUi } from './mobile/h5Copy';
import {
  readSavedWebWorkspaces,
  removeSavedWebWorkspace,
  syncSavedWorkspacesForCredential,
  upsertSavedWebWorkspace,
} from './webWorkspaceList';

export {
  readSavedWebWorkspaces,
  removeSavedWebWorkspace,
  syncSavedWorkspacesForCredential,
  upsertSavedWebWorkspace,
};

interface VpsMetaResponse {
  ok: boolean;
  version?: string;
  generation?: string;
  capabilities?: string[];
  role?: string;
  workspaceId?: string;
  shareLabel?: string;
}

function parseRole(raw: unknown): 'admin' | RemoteVpsShareRole {
  if (raw === 'viewer' || raw === 'editor' || raw === 'collaborator') return raw;
  return 'admin';
}

function decodeBase64UrlJson(encoded: string): Record<string, unknown> | null {
  try {
    const normalized = encoded.replace(/-/g, '+').replace(/_/g, '/');
    const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
    const binary = atob(normalized + pad);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const text = new TextDecoder().decode(bytes);
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function parseInviteInput(raw: string): {
  endpoint?: string;
  token: string;
  workspaceId?: string;
  workspaceName?: string;
} {
  const trimmed = raw.trim();
  const extractPayload = (payload: Record<string, unknown> | null) => {
    const token = typeof payload?.token === 'string' ? payload.token.trim() : '';
    const endpoint = typeof payload?.endpoint === 'string' ? payload.endpoint.trim() : '';
    const workspaceName = typeof payload?.name === 'string' ? payload.name.trim() : '';
    const workspaceId = typeof payload?.workspaceId === 'string' ? payload.workspaceId.trim() : '';
    if (!token) return null;
    return {
      token,
      ...(endpoint ? { endpoint } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      ...(workspaceName ? { workspaceName } : {}),
    };
  };
  // Match Pulse Canvas native share invite code (supports pasting an entire chat message).
  const shareMatch = /pulse-share:\/\/v1\/([A-Za-z0-9_-]+)/.exec(trimmed);
  if (shareMatch) {
    const extracted = extractPayload(decodeBase64UrlJson(shareMatch[1]));
    if (extracted) return extracted;
  }
  // Match desktop one-click deep link `pulse-canvas://join?code=<base64url>` (even inside chat text).
  const deepLinkMatch = /pulse-canvas:\/\/join\?[^\s]*\bcode=([A-Za-z0-9_%=-]+)/.exec(trimmed);
  if (deepLinkMatch) {
    let rawCode = deepLinkMatch[1];
    try {
      rawCode = decodeURIComponent(rawCode);
    } catch {
      // Keep raw capture if percent-decoding fails.
    }
    const extracted = extractPayload(decodeBase64UrlJson(rawCode.replace(/^pulse-share:\/\/v1\//, '')));
    if (extracted) return extracted;
  }
  if (
    trimmed.startsWith('pulse://') ||
    trimmed.startsWith('pulse-canvas://') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://')
  ) {
    try {
      const parsed = new URL(trimmed);
      const invite = (parsed.searchParams.get('invite') ?? parsed.searchParams.get('code') ?? '').trim();
      if (invite) {
        const stripped = invite.replace(/^pulse-share:\/\/v1\//, '');
        const extracted = extractPayload(decodeBase64UrlJson(stripped));
        if (extracted) return extracted;
      }
      const token = parsed.searchParams.get('token')?.trim();
      const endpoint = parsed.searchParams.get('endpoint')?.trim();
      if (token) {
        return { token, ...(endpoint ? { endpoint } : {}) };
      }
    } catch {
      // Fall back to treating raw input as a token.
    }
  }
  return { token: trimmed };
}

function readCredentialsFromUrl(): WebHostStoredCredentials | null {
  try {
    const url = new URL(window.location.href);
    const hashParams = new URLSearchParams(url.hash.replace(/^#/, ''));
    const inviteParam = (
      url.searchParams.get('invite') ??
      url.searchParams.get('code') ??
      hashParams.get('invite') ??
      hashParams.get('code') ??
      ''
    ).trim();
    const senderName = (url.searchParams.get('name') ?? hashParams.get('name') ?? '').trim();

    let token = (url.searchParams.get('token') ?? hashParams.get('token') ?? '').trim();
    let endpoint = (url.searchParams.get('endpoint') ?? hashParams.get('endpoint') ?? '').trim();
    let workspaceName = '';

    if (inviteParam) {
      const decoded = inviteParam.includes('pulse-share://v1/')
        ? parseInviteInput(inviteParam)
        : (() => {
            const payload = decodeBase64UrlJson(inviteParam);
            const t = typeof payload?.token === 'string' ? payload.token.trim() : '';
            const ep = typeof payload?.endpoint === 'string' ? payload.endpoint.trim() : '';
            const name = typeof payload?.name === 'string' ? payload.name.trim() : '';
            return t
              ? { token: t, ...(ep ? { endpoint: ep } : {}), ...(name ? { workspaceName: name } : {}) }
              : null;
          })();
      if (decoded?.token) {
        token = decoded.token;
        if (decoded.endpoint) endpoint = decoded.endpoint;
        if (decoded.workspaceName) workspaceName = decoded.workspaceName;
      }
    }

    if (!token) return null;

    // Strip credentials from the address bar immediately so they do not linger in history/screenshots.
    for (const key of ['token', 'endpoint', 'invite', 'code', 'name']) {
      url.searchParams.delete(key);
      hashParams.delete(key);
    }
    const nextHash = hashParams.toString();
    url.hash = nextHash ? `#${nextHash}` : '';
    window.history.replaceState(null, '', url.toString());
    return {
      endpoint,
      token,
      ...(senderName ? { senderName } : {}),
      ...(workspaceName ? { workspaceName } : {}),
    };
  } catch {
    return null;
  }
}

function readStoredCredentials(): WebHostStoredCredentials | null {
  try {
    const raw = window.localStorage.getItem(WEB_HOST_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<WebHostStoredCredentials>;
    if (typeof parsed.token !== 'string' || !parsed.token.trim()) return null;
    return {
      endpoint: typeof parsed.endpoint === 'string' ? parsed.endpoint : '',
      token: parsed.token.trim(),
      ...(typeof parsed.senderName === 'string' && parsed.senderName.trim()
        ? { senderName: parsed.senderName.trim() }
        : {}),
      ...(typeof parsed.workspaceName === 'string' && parsed.workspaceName.trim()
        ? { workspaceName: parsed.workspaceName.trim() }
        : {}),
    };
  } catch {
    return null;
  }
}

export function saveWebHostCredentials(creds: WebHostStoredCredentials): void {
  try {
    window.localStorage.setItem(WEB_HOST_STORAGE_KEY, JSON.stringify(creds));
  } catch {
    // Ignore storage quota / private mode errors.
  }
}

export function clearWebHostCredentials(): void {
  try {
    window.localStorage.removeItem(WEB_HOST_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}

export async function verifyWebHostCredentials(
  creds: WebHostStoredCredentials,
): Promise<{ ok: true; session: WebHostAuthSession } | { ok: false; error: string; status?: number }> {
  const en = isEnglishUi();
  const endpoint = normalizeEndpoint(creds.endpoint);
  const token = creds.token.trim();
  if (!token) {
    return {
      ok: false,
      error: en ? 'Please enter a VPS token or share link.' : '请输入访问令牌或分享链接。',
    };
  }
  try {
    const res = await fetch(`${endpoint}/v1/meta`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5_000),
    });
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        status: res.status,
        error: en ? 'Invalid or expired token (401).' : '访问令牌无效或已过期 (401)。',
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: en ? `VPS daemon returned HTTP ${res.status}.` : `主机返回 HTTP ${res.status}。`,
      };
    }
    const meta = (await res.json()) as VpsMetaResponse;
    if (!meta.ok) {
      return {
        ok: false,
        error: en ? 'Unexpected response from VPS daemon.' : '主机返回了异常响应。',
      };
    }
    const role = parseRole(meta.role);
    const senderName =
      creds.senderName?.trim() || meta.shareLabel?.trim() || (role === 'admin' ? 'Owner' : 'Web Guest');
    return {
      ok: true,
      session: {
        endpoint,
        token,
        role,
        ...(meta.workspaceId ? { workspaceId: meta.workspaceId } : {}),
        ...(creds.workspaceName ? { workspaceName: creds.workspaceName } : {}),
        ...(meta.shareLabel ? { shareLabel: meta.shareLabel } : {}),
        ...(meta.version ? { version: meta.version } : {}),
        ...(meta.generation ? { generation: meta.generation } : {}),
        ...(meta.capabilities?.includes('multiplexed-events') ? { multiplexedEvents: true } : {}),
        senderName,
        clientId: getOrCreateWebClientId(),
      },
    };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? err.message
          : en
            ? 'Unable to reach VPS daemon.'
            : '无法连接到远程主机。',
    };
  }
}

async function mountAuthGate(
  root: HTMLElement,
  initial: Partial<WebHostStoredCredentials>,
  initialError?: string,
): Promise<WebHostAuthSession> {
  const { mountReactAuthGate } = await import('./mobile/views/WebAuthGate');
  return mountReactAuthGate(root, {
    initial,
    initialError,
    parseInviteInput,
    verify: verifyWebHostCredentials,
    saveCredentials: saveWebHostCredentials,
  });
}

function rememberSessionWorkspace(session: WebHostAuthSession): void {
  if (!session.workspaceId) return;
  const entry = {
    workspaceId: session.workspaceId,
    ...(session.workspaceName ? { workspaceName: session.workspaceName } : {}),
    ...(session.shareLabel ? { shareLabel: session.shareLabel } : {}),
    endpoint: session.endpoint,
    token: session.token,
    senderName: session.senderName,
  };
  upsertSavedWebWorkspace(entry);
  pushMountToPrimaryHost(entry);
}

function finalizeAuthenticatedSession(
  candidate: WebHostStoredCredentials,
  session: WebHostAuthSession,
): WebHostAuthSession {
  saveWebHostCredentials(candidate);
  if (session.role === 'admin' && !session.workspaceId) {
    savePrimaryHost(candidate);
    const beforeIds = new Set(readSavedWebWorkspaces().map((w) => w.workspaceId));
    void syncPrimaryHostMounts(candidate).then((after) => {
      if (after.some((w) => !beforeIds.has(w.workspaceId))) {
        window.dispatchEvent(new CustomEvent('pulse:reload-workspaces'));
      }
    });
  } else {
    rememberSessionWorkspace(session);
  }
  return session;
}

export async function resolveWebHostSession(root: HTMLElement): Promise<WebHostAuthSession> {
  const pairingFromUrl = readPairingCodeFromUrl();
  let pairedCreds: WebHostStoredCredentials | null = null;
  let pairingError: string | undefined;
  if (pairingFromUrl) {
    const exchanged = await exchangePairingCode(pairingFromUrl);
    if (exchanged.ok) {
      pairedCreds = exchanged.creds;
    } else {
      pairingError = exchanged.error;
    }
  }

  if (pairingError) {
    const session = await mountAuthGate(root, { endpoint: pairingFromUrl?.endpoint }, pairingError);
    return finalizeAuthenticatedSession(
      { endpoint: session.endpoint, token: session.token, senderName: session.senderName },
      session,
    );
  }

  const fromUrl = readCredentialsFromUrl();
  const stored = readStoredCredentials();
  const primary = readPrimaryHost();
  const candidates: WebHostStoredCredentials[] = [];
  const seen = new Set<string>();
  const pushCandidate = (c: WebHostStoredCredentials | null | undefined) => {
    if (!c?.token?.trim()) return;
    const key = `${normalizeEndpoint(c.endpoint)}::${c.token.trim()}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(c);
  };

  pushCandidate(pairedCreds);
  pushCandidate(fromUrl);
  pushCandidate(stored);
  pushCandidate(primary);
  for (const saved of readSavedWebWorkspaces()) {
    pushCandidate({
      endpoint: saved.endpoint,
      token: saved.token,
      ...(saved.senderName ? { senderName: saved.senderName } : {}),
      ...(saved.workspaceName ? { workspaceName: saved.workspaceName } : {}),
    });
  }

  let firstError: string | undefined;
  let firstStatus: number | undefined;
  let firstCandidate: WebHostStoredCredentials | undefined;
  for (const candidate of candidates) {
    if (!firstCandidate) firstCandidate = candidate;
    const verified = await verifyWebHostCredentials(candidate);
    if (verified.ok) {
      return finalizeAuthenticatedSession(candidate, verified.session);
    }
    if (!firstError) {
      firstError = verified.error;
      firstStatus = verified.status;
    }
    // Prune stale saved workspace entries that return 401/403 so they stop failing on reload.
    if (verified.status === 401 || verified.status === 403) {
      const failedEndpoint = normalizeEndpoint(candidate.endpoint);
      const stale = readSavedWebWorkspaces().filter(
        (w) => w.endpoint === failedEndpoint && w.token === candidate.token.trim(),
      );
      for (const s of stale) removeSavedWebWorkspace(s.workspaceId);
    }
  }

  const isAuthError = firstStatus === 401 || firstStatus === 403;
  const initialGate = isAuthError && firstCandidate ? { ...firstCandidate, token: '' } : (firstCandidate ?? {});
  const session = await mountAuthGate(root, initialGate, firstError);
  return finalizeAuthenticatedSession(
    { endpoint: session.endpoint, token: session.token, senderName: session.senderName, ...(session.workspaceName ? { workspaceName: session.workspaceName } : {}) },
    session,
  );
}
