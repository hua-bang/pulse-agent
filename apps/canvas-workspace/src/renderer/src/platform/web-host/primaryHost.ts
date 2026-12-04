import { parseInviteInput, saveWebHostCredentials, verifyWebHostCredentials } from './authGate';
import {
  WEB_HOST_PRIMARY_KEY,
  normalizeEndpoint,
  type WebHostAuthSession,
  type WebHostSavedWorkspace,
  type WebHostStoredCredentials,
} from './types';
import { readSavedWebWorkspaces, upsertSavedWebWorkspace } from './webWorkspaceList';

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

export function savePrimaryHost(creds: WebHostStoredCredentials): void {
  try {
    window.localStorage.setItem(
      WEB_HOST_PRIMARY_KEY,
      JSON.stringify({
        endpoint: normalizeEndpoint(creds.endpoint),
        token: creds.token.trim(),
        ...(creds.senderName?.trim() ? { senderName: creds.senderName.trim() } : {}),
      }),
    );
  } catch {
    // Ignore storage quota / private mode errors.
  }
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

/** Render the compact Primary Host status/bind card for the mobile H5 drawer. */
export function renderPrimaryHostDrawerHtml(session: Pick<WebHostAuthSession, 'endpoint' | 'token' | 'role' | 'workspaceId'>): string {
  const primary = readPrimaryHost();
  if (primary) {
    const onPrimaryAdmin =
      session.role === 'admin' && !session.workspaceId && isSameCredential(session, primary);
    return `
      <div class="pulse-h5-primary-card">
        <div class="pulse-h5-primary-head">
          <span class="pulse-h5-primary-title"><span class="pulse-h5-dot"></span>主机器</span>
          <span class="pulse-h5-primary-sync">☁ 多端同步</span>
        </div>
        <div class="pulse-h5-primary-host">${escapeHtml(formatPrimaryHostLabel(primary.endpoint))}</div>
        <div class="pulse-h5-primary-actions">
          ${!onPrimaryAdmin ? '<button type="button" class="pulse-h5-primary-btn is-accent" data-drawer-return-primary>回到主机器</button>' : ''}
          <button type="button" class="pulse-h5-primary-btn" data-drawer-unbind-primary>解绑主机器</button>
        </div>
      </div>`;
  }
  return `
    <div class="pulse-h5-primary-card is-unbound">
      <div class="pulse-h5-primary-head">
        <span class="pulse-h5-primary-title">独立模式（未绑主机器）</span>
      </div>
      <div class="pulse-h5-primary-desc">可直接查看共享工作区；绑定主 VPS 后解锁全局 Agent 与多设备同步。</div>
      <div class="pulse-h5-primary-actions">
        <button type="button" class="pulse-h5-primary-btn is-accent" data-drawer-bind-primary>绑定主机器（可选）</button>
      </div>
    </div>`;
}

/** Open a clean bottom sheet for optionally binding a Primary VPS Host (Admin Token). */
export function openBindPrimaryHostSheet(
  verify: (creds: WebHostStoredCredentials) => Promise<{ ok: true; session: WebHostAuthSession } | { ok: false; error: string }>,
  parseInput: (raw: string) => { endpoint?: string; token: string },
  saveActiveCreds: (creds: WebHostStoredCredentials) => void,
  onToast: (msg: string) => void,
): void {
  const SHEET_ID = 'pulse-h5-bind-primary-sheet';
  document.getElementById(SHEET_ID)?.remove();
  const backdrop = document.createElement('div');
  backdrop.id = SHEET_ID;
  backdrop.className = 'pulse-h5-sheet-backdrop is-open';
  backdrop.innerHTML = `
    <div class="pulse-h5-sheet is-open" role="dialog" aria-label="绑定主机器">
      <div class="pulse-h5-sheet-handle"></div>
      <div class="pulse-h5-sheet-head">
        <span class="pulse-h5-sheet-title">绑定主机器（Primary Host）</span>
        <button type="button" class="pulse-h5-sheet-close" data-bind-close aria-label="关闭">✕</button>
      </div>
      <form class="pulse-h5-bind-form" data-bind-form>
        <p class="pulse-h5-primary-desc">绑定后，此 VPS + Admin Token 即成为你的云端身份：解锁全局 Agent，并把本地已保存的共享工作区同步到所有浏览器。</p>
        <input type="url" name="endpoint" class="pulse-h5-bind-input" placeholder="主 VPS 地址（如 https://vps.example.com）" autocomplete="off" />
        <input type="password" name="token" class="pulse-h5-bind-input" placeholder="Admin Token（或直接粘贴含 token 的链接）" autocomplete="off" required />
        <div class="pulse-h5-primary-err" data-bind-err hidden></div>
        <button type="submit" class="pulse-h5-bind-submit" data-bind-submit>确认绑定并同步</button>
      </form>
    </div>`;
  document.body.appendChild(backdrop);

  const close = () => backdrop.remove();
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });
  backdrop.querySelector('[data-bind-close]')?.addEventListener('click', close);

  const form = backdrop.querySelector<HTMLFormElement>('[data-bind-form]');
  const errEl = backdrop.querySelector<HTMLElement>('[data-bind-err]');
  const submitBtn = backdrop.querySelector<HTMLButtonElement>('[data-bind-submit]');
  form?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const rawEndpoint = String(fd.get('endpoint') ?? '').trim();
    const rawToken = String(fd.get('token') ?? '').trim();
    const parsed = parseInput(rawToken);
    const endpoint = normalizeEndpoint(rawEndpoint || parsed.endpoint || '');
    const token = parsed.token.trim();
    if (!token || !submitBtn || !errEl) return;

    errEl.hidden = true;
    submitBtn.disabled = true;
    submitBtn.textContent = '验证中…';
    try {
      const result = await verify({ endpoint, token });
      if (!result.ok) {
        errEl.textContent = result.error;
        errEl.hidden = false;
        return;
      }
      if (result.session.role !== 'admin' || result.session.workspaceId) {
        errEl.textContent = '请填写主 VPS 的 Admin Token（当前输入的是单个工作区分享链接）。';
        errEl.hidden = false;
        return;
      }
      const creds: WebHostStoredCredentials = { endpoint, token, senderName: result.session.senderName };
      savePrimaryHost(creds);
      saveActiveCreds(creds);
      await syncPrimaryHostMounts(creds);
      close();
      onToast('已绑定主机器并同步工作区');
      window.location.reload();
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = '确认绑定并同步';
    }
  });
}

/** Handle bind / return / unbind actions from the mobile drawer Primary Host card. */
export function handlePrimaryHostDrawerAction(
  action: 'bind' | 'return' | 'unbind',
  onToast: (msg: string) => void,
): void {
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
  onToast('已解绑主机器，已挂载的共享工作区仍保留在本机');
}
