import type { RemoteVpsShareRole } from '../../../../shared/api/remote-vps';
import {
  WEB_HOST_STORAGE_KEY,
  WEB_HOST_WORKSPACES_KEY,
  getOrCreateWebClientId,
  normalizeEndpoint,
  type WebHostAuthSession,
  type WebHostSavedWorkspace,
  type WebHostStoredCredentials,
} from './types';

interface VpsMetaResponse {
  ok: boolean;
  version?: string;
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
  return next;
}

export async function verifyWebHostCredentials(
  creds: WebHostStoredCredentials,
): Promise<{ ok: true; session: WebHostAuthSession } | { ok: false; error: string }> {
  const endpoint = normalizeEndpoint(creds.endpoint);
  const token = creds.token.trim();
  if (!token) {
    return { ok: false, error: 'Please enter a VPS token or share link.' };
  }
  try {
    const res = await fetch(`${endpoint}/v1/meta`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8_000),
    });
    if (res.status === 401 || res.status === 403) {
      return { ok: false, error: 'Invalid or expired token (401).' };
    }
    if (!res.ok) {
      return { ok: false, error: `VPS daemon returned HTTP ${res.status}.` };
    }
    const meta = (await res.json()) as VpsMetaResponse;
    if (!meta.ok) {
      return { ok: false, error: 'Unexpected response from VPS daemon.' };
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
        senderName,
        clientId: getOrCreateWebClientId(),
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Unable to reach VPS daemon.',
    };
  }
}

function mountAuthGate(
  root: HTMLElement,
  initial: Partial<WebHostStoredCredentials>,
  initialError?: string,
): Promise<WebHostAuthSession> {
  return new Promise((resolveSession) => {
    const isZh = typeof navigator !== 'undefined' && navigator.language.toLowerCase().startsWith('zh');
    const copy = isZh
      ? {
          eyebrow: 'PULSE CANVAS · WEB',
          title: '连接到远程工作区',
          subtitle: '支持直接粘贴桌面端「Share」生成的 pulse-share://v1/... 邀请码，或 VPS 管理员 Token。',
          tokenLabel: '共享邀请码 / VPS Token',
          tokenPlaceholder: '粘贴 pulse-share://v1/... 或 PULSE_VPS_TOKEN',
          nameLabel: '协作昵称（可选）',
          namePlaceholder: '例如：Jasper（手机）',
          advanced: '自定义 VPS 地址（使用邀请码时无需填写）',
          endpointLabel: 'VPS 地址（留空默认当前域名）',
          submit: '进入工作区',
          connecting: '连接中...',
        }
      : {
          eyebrow: 'PULSE CANVAS · WEB',
          title: 'Connect to Workspace',
          subtitle: 'Paste a pulse-share://v1/... invite code from desktop Share, or your VPS admin token.',
          tokenLabel: 'Invite Code or VPS Token',
          tokenPlaceholder: 'Paste pulse-share://v1/... or PULSE_VPS_TOKEN',
          nameLabel: 'Display Name (optional)',
          namePlaceholder: 'e.g. Jasper (Mobile)',
          advanced: 'Custom VPS Endpoint (optional for invite codes)',
          endpointLabel: 'VPS Endpoint URL (blank = current origin)',
          submit: 'Open Workspace',
          connecting: 'Connecting...',
        };

    const defaultEndpoint = initial.endpoint?.trim() || '';
    root.innerHTML = `
      <div class="pulse-web-auth-backdrop">
        <form class="pulse-web-auth-card" id="pulse-web-auth-form">
          <div class="pulse-web-auth-header">
            <img class="pulse-web-auth-logo" src="/icon.png" alt="Pulse Canvas" />
            <div class="pulse-web-auth-heading">
              <span class="pulse-web-auth-eyebrow">${copy.eyebrow}</span>
              <h1 class="pulse-web-auth-title">${copy.title}</h1>
            </div>
          </div>
          <div class="pulse-web-auth-body">
            <p class="pulse-web-auth-subtitle">${copy.subtitle}</p>
            <label class="pulse-web-auth-row">
              <span>${copy.tokenLabel}</span>
              <input id="pulse-web-token" type="password" autocomplete="off" required placeholder="${copy.tokenPlaceholder}" value="" />
            </label>
            <label class="pulse-web-auth-row">
              <span>${copy.nameLabel}</span>
              <input id="pulse-web-name" type="text" autocomplete="name" placeholder="${copy.namePlaceholder}" value="" />
            </label>
            <details class="pulse-web-auth-advanced" ${defaultEndpoint ? 'open' : ''}>
              <summary>${copy.advanced}</summary>
              <label class="pulse-web-auth-row">
                <span>${copy.endpointLabel}</span>
                <input id="pulse-web-endpoint" type="url" placeholder="${window.location.origin}" value="" />
              </label>
            </details>
            <div id="pulse-web-auth-error" class="pulse-web-auth-error" role="alert"></div>
            <button id="pulse-web-auth-submit" type="submit" class="pulse-web-auth-submit">${copy.submit}</button>
          </div>
        </form>
      </div>
    `;

    const form = document.getElementById('pulse-web-auth-form') as HTMLFormElement;
    const tokenInput = document.getElementById('pulse-web-token') as HTMLInputElement;
    const nameInput = document.getElementById('pulse-web-name') as HTMLInputElement;
    const endpointInput = document.getElementById('pulse-web-endpoint') as HTMLInputElement;
    const errorEl = document.getElementById('pulse-web-auth-error') as HTMLDivElement;
    const submitBtn = document.getElementById('pulse-web-auth-submit') as HTMLButtonElement;

    if (initial.token) tokenInput.value = initial.token;
    if (initial.senderName) nameInput.value = initial.senderName;
    if (defaultEndpoint) endpointInput.value = defaultEndpoint;
    if (initialError) errorEl.textContent = initialError;

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      errorEl.textContent = '';
      submitBtn.disabled = true;
      submitBtn.textContent = copy.connecting;
      try {
        const parsed = parseInviteInput(tokenInput.value);
        const creds: WebHostStoredCredentials = {
          endpoint: parsed.endpoint ?? endpointInput.value.trim(),
          token: parsed.token,
          ...(nameInput.value.trim() ? { senderName: nameInput.value.trim() } : {}),
          ...(parsed.workspaceName ? { workspaceName: parsed.workspaceName } : {}),
        };
        const result = await verifyWebHostCredentials(creds);
        if (!result.ok) {
          errorEl.textContent = result.error;
          return;
        }
        saveWebHostCredentials(creds);
        root.innerHTML = '';
        resolveSession(result.session);
      } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = copy.submit;
      }
    });
  });
}

function rememberSessionWorkspace(session: WebHostAuthSession): void {
  if (!session.workspaceId) return;
  upsertSavedWebWorkspace({
    workspaceId: session.workspaceId,
    ...(session.workspaceName ? { workspaceName: session.workspaceName } : {}),
    ...(session.shareLabel ? { shareLabel: session.shareLabel } : {}),
    endpoint: session.endpoint,
    token: session.token,
    senderName: session.senderName,
  });
}

export async function resolveWebHostSession(root: HTMLElement): Promise<WebHostAuthSession> {
  const fromUrl = readCredentialsFromUrl();
  const stored = readStoredCredentials();
  const candidates: WebHostStoredCredentials[] = [];
  const seen = new Set<string>();
  const pushCandidate = (c: WebHostStoredCredentials | null | undefined) => {
    if (!c?.token?.trim()) return;
    const key = `${normalizeEndpoint(c.endpoint)}::${c.token.trim()}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(c);
  };

  pushCandidate(fromUrl);
  pushCandidate(stored);
  for (const saved of readSavedWebWorkspaces()) {
    pushCandidate({
      endpoint: saved.endpoint,
      token: saved.token,
      ...(saved.senderName ? { senderName: saved.senderName } : {}),
      ...(saved.workspaceName ? { workspaceName: saved.workspaceName } : {}),
    });
  }

  let firstError: string | undefined;
  let firstCandidate: WebHostStoredCredentials | undefined;
  for (const candidate of candidates) {
    if (!firstCandidate) firstCandidate = candidate;
    const verified = await verifyWebHostCredentials(candidate);
    if (verified.ok) {
      saveWebHostCredentials(candidate);
      rememberSessionWorkspace(verified.session);
      return verified.session;
    }
    if (!firstError) firstError = verified.error;
    // Prune stale saved workspace entries that return 401/403 so they stop failing on reload.
    if (verified.error.includes('401')) {
      const failedEndpoint = normalizeEndpoint(candidate.endpoint);
      const stale = readSavedWebWorkspaces().filter(
        (w) => w.endpoint === failedEndpoint && w.token === candidate.token.trim(),
      );
      for (const s of stale) removeSavedWebWorkspace(s.workspaceId);
    }
  }

  const session = await mountAuthGate(root, firstCandidate ?? {}, firstError);
  rememberSessionWorkspace(session);
  return session;
}
