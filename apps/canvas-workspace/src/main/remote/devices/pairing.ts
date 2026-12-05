import type {
  DevicePairingCreateResult,
  DevicePairingStatusResult,
  DevicePairingTarget,
} from '../../../shared/api/remote-vps';
import { resolveRemoteTargetFromConfig } from '../client';
import { resolveRemoteToken } from '../config';
import { getLocalHostStatus } from '../local-host';
import { collectOwnedSshEntries, toDeviceWorkspaceConfigDto } from './index';

const HOSTED_WEB_APP_ORIGIN = 'https://pulse-canvas-web.pages.dev';

export function isLoopbackUrl(url: string | undefined): boolean {
  if (!url) return true;
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?/i.test(url.trim());
}

export interface PublicEndpointProbe {
  reachable: boolean;
  webUi: boolean;
}

export async function probePublicEndpointHealth(
  baseUrl: string,
  fetchFn: typeof fetch = fetch,
): Promise<PublicEndpointProbe> {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  if (!clean || isLoopbackUrl(clean)) return { reachable: false, webUi: false };
  try {
    const res = await fetchFn(`${clean}/health`, {
      signal: AbortSignal.timeout(2_500),
    });
    if (!res.ok) return { reachable: false, webUi: false };
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean; webUi?: boolean };
    if (!body?.ok) return { reachable: false, webUi: false };
    return { reachable: true, webUi: Boolean(body.webUi) };
  } catch {
    return { reachable: false, webUi: false };
  }
}

export function formatPairingUrl(baseUrl: string, code: string, webUiServed: boolean): string | null {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  if (!clean || isLoopbackUrl(clean)) return null;
  if (webUiServed) {
    return `${clean}/?pair=${encodeURIComponent(code)}`;
  }
  // Headless HTTPS daemons (without bundled PULSE_VPS_WEB_DIR) pair via the hosted
  // HTTPS Web/H5 shell, which exchanges the single-use code directly over CORS.
  if (clean.startsWith('https://')) {
    return `${HOSTED_WEB_APP_ORIGIN}/?pair=${encodeURIComponent(code)}&endpoint=${encodeURIComponent(clean)}`;
  }
  return null;
}

export function buildPairingUrls(params: {
  code: string;
  httpsUrl?: string;
  directIpUrl?: string;
  lanEndpoint?: string;
  remoteEndpoint?: string;
  webUiServed?: boolean;
}): { qrUrl?: string; lanUrl?: string; tailscaleUrl?: string; endpoint?: string } {
  const clean = (u?: string) => u?.trim().replace(/\/+$/, '') || undefined;
  const webUi = params.webUiServed !== false;
  const httpsBase = clean(params.httpsUrl);
  const directTsBase = clean(params.directIpUrl);
  const lanBase = clean(params.lanEndpoint);
  const remoteBase = clean(params.remoteEndpoint);

  const tailscaleBase = httpsBase || directTsBase;
  const primaryBase =
    (remoteBase && !isLoopbackUrl(remoteBase) ? remoteBase : undefined) ||
    httpsBase ||
    directTsBase ||
    (lanBase && !isLoopbackUrl(lanBase) ? lanBase : undefined);

  const qrUrl = primaryBase ? formatPairingUrl(primaryBase, params.code, webUi) ?? undefined : undefined;
  const lanUrl = lanBase ? formatPairingUrl(lanBase, params.code, webUi) ?? undefined : undefined;
  const tailscaleUrl = tailscaleBase
    ? formatPairingUrl(tailscaleBase, params.code, webUi) ?? undefined
    : undefined;

  return {
    ...(qrUrl ? { qrUrl, endpoint: primaryBase } : {}),
    ...(lanUrl ? { lanUrl } : {}),
    ...(tailscaleUrl ? { tailscaleUrl } : {}),
  };
}

export async function selectVerifiedRemotePairingUrl(params: {
  code: string;
  remoteEndpoint?: string;
  advertisedTailscaleUrl?: string;
  probe?: (baseUrl: string) => Promise<PublicEndpointProbe>;
}): Promise<{ ok: true; qrUrl: string; endpoint: string } | { ok: false; error: string }> {
  const probe = params.probe ?? probePublicEndpointHealth;
  const candidates: string[] = [];
  const pushUnique = (raw?: string) => {
    const clean = raw?.trim().replace(/\/+$/, '');
    if (clean && !isLoopbackUrl(clean) && !candidates.includes(clean)) {
      candidates.push(clean);
    }
  };
  // Prefer a known working configured remote endpoint over unverified Tailscale DNS metadata.
  pushUnique(params.remoteEndpoint);
  pushUnique(params.advertisedTailscaleUrl);

  if (candidates.length === 0) {
    return {
      ok: false,
      error: '该服务器尚未配置可从手机访问的公网或 Tailscale 地址，请先在服务器启用 Tailscale Serve / HTTPS 后重试。',
    };
  }

  let sawHttpWithoutWebUi = false;
  for (const base of candidates) {
    const health = await probe(base);
    if (!health.reachable) continue;
    const url = formatPairingUrl(base, params.code, health.webUi);
    if (url) {
      return { ok: true, qrUrl: url, endpoint: base };
    }
    sawHttpWithoutWebUi = true;
  }

  if (sawHttpWithoutWebUi) {
    return {
      ok: false,
      error:
        '该服务器的守护进程未启用内嵌 Web 页面（PULSE_VPS_WEB_DIR）且当前地址不是 HTTPS，暂无法生成手机扫码链接。请启用 Tailscale Serve HTTPS 或配置 Web 资源目录。',
    };
  }

  return {
    ok: false,
    error:
      '检测到的服务器地址当前无法从手机访问（Tailscale HTTPS Serve 可能未开启）。请先在服务器开启 Tailscale Serve 或配置可达的 HTTPS 地址。',
  };
}

/**
 * Parse a universal single-use pairing URL (`https://host:port/?pair=<code>` or
 * `https://pulse-canvas-web.pages.dev/?pair=<code>&endpoint=<ep>`).
 */
export function parsePairingLink(raw: string): { endpoint: string; code: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const code = parsed.searchParams.get('pair')?.trim() || '';
    if (!code) return null;
    const explicitEndpoint = parsed.searchParams.get('endpoint')?.trim();
    const base = explicitEndpoint
      ? explicitEndpoint.replace(/\/+$/, '')
      : `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
    if (!/^https?:\/\//i.test(base)) return null;
    return { endpoint: base, code };
  } catch {
    return null;
  }
}

async function resolvePairingEndpoint(target: DevicePairingTarget): Promise<
  | {
      ok: true;
      kind: 'local' | 'remote';
      apiBase: string;
      token: string;
      webServed?: boolean;
      httpsUrl?: string;
      directIpUrl?: string;
      lanEndpoint?: string;
      remoteEndpoint?: string;
    }
  | { ok: false; error: string }
> {
  if (target.kind === 'local') {
    const status = await getLocalHostStatus();
    if (!status.running || !status.token) {
      return { ok: false, error: '请先开启「允许手机 / 远端访问」后再生成配对二维码。' };
    }
    return {
      ok: true,
      kind: 'local',
      apiBase: status.localUrl,
      token: status.token,
      webServed: status.webServed,
      httpsUrl: status.publicUrl,
      lanEndpoint: status.endpoint,
    };
  }

  const lookupKey = target.deviceId?.trim() || target.sshHost?.trim();
  if (!lookupKey) return { ok: false, error: 'Device identifier is required.' };
  const entry = collectOwnedSshEntries().find(
    (e) => e.id === lookupKey || (e.sshHost && e.sshHost === lookupKey),
  );
  if (!entry) return { ok: false, error: `Remote device "${lookupKey}" is not connected.` };

  const dto = toDeviceWorkspaceConfigDto(entry);
  const resolved = await resolveRemoteTargetFromConfig(`__pair_${entry.id}`, dto);
  const token = resolved.token || resolveRemoteToken(dto);
  let tailscaleUrl = entry.tailscaleUrl;
  if (!tailscaleUrl) {
    try {
      const metaRes = await fetch(`${resolved.endpoint}/v1/meta`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(4_000),
      });
      const meta = (await metaRes.json().catch(() => ({}))) as { tailscaleUrl?: string };
      if (meta.tailscaleUrl) tailscaleUrl = meta.tailscaleUrl;
    } catch {
      // Ignore meta probe failure; pairing create will surface the actual error.
    }
  }
  return {
    ok: true,
    kind: 'remote',
    apiBase: resolved.endpoint,
    token,
    httpsUrl: tailscaleUrl,
    remoteEndpoint: entry.endpoint,
  };
}

export async function createDevicePairing(
  target: DevicePairingTarget,
): Promise<DevicePairingCreateResult> {
  try {
    const resolved = await resolvePairingEndpoint(target);
    if (!resolved.ok) return { ok: false, error: resolved.error };

    const res = await fetch(`${resolved.apiBase}/v1/pairing/create`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resolved.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(6_000),
    });
    const body = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      code?: string;
      expiresAt?: number;
      ttlMs?: number;
      message?: string;
    };
    if (!res.ok || !body.ok || !body.code) {
      return {
        ok: false,
        error:
          res.status === 404
            ? '远端守护进程版本较旧，请先点击「一键升级」后再扫码配对。'
            : body.message || `HTTP ${res.status}`,
      };
    }

    if (resolved.kind === 'remote') {
      const verified = await selectVerifiedRemotePairingUrl({
        code: body.code,
        remoteEndpoint: resolved.remoteEndpoint,
        advertisedTailscaleUrl: resolved.httpsUrl,
      });
      if (!verified.ok) {
        return { ok: false, error: verified.error };
      }
      return {
        ok: true,
        code: body.code,
        expiresAt: body.expiresAt,
        ttlMs: body.ttlMs,
        qrUrl: verified.qrUrl,
        endpoint: verified.endpoint,
      };
    }

    const urls = buildPairingUrls({
      code: body.code,
      httpsUrl: resolved.httpsUrl,
      directIpUrl: resolved.directIpUrl,
      lanEndpoint: resolved.lanEndpoint,
      webUiServed: resolved.webServed !== false,
    });
    if (!urls.qrUrl) {
      return {
        ok: false,
        error:
          resolved.webServed === false
            ? '本机 Web 前端资源尚未构建（请先运行 build:web）或启用 Tailscale HTTPS 后重试。'
            : '未能检测到可用的局域网或 Tailscale 地址。',
      };
    }

    return {
      ok: true,
      code: body.code,
      expiresAt: body.expiresAt,
      ttlMs: body.ttlMs,
      ...urls,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function getDevicePairingStatus(
  target: DevicePairingTarget,
  code: string,
): Promise<DevicePairingStatusResult> {
  try {
    const resolved = await resolvePairingEndpoint(target);
    if (!resolved.ok) return { ok: false, error: resolved.error };

    const res = await fetch(
      `${resolved.apiBase}/v1/pairing/status?code=${encodeURIComponent(code)}`,
      {
        headers: { Authorization: `Bearer ${resolved.token}` },
        signal: AbortSignal.timeout(4_500),
      },
    );
    const body = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      state?: 'pending' | 'consumed' | 'expired';
      expiresAt?: number;
      consumedAt?: number;
      clientLabel?: string;
      message?: string;
    };
    if (!res.ok || !body.ok) {
      return { ok: false, error: body.message || `HTTP ${res.status}` };
    }
    return {
      ok: true,
      state: body.state,
      expiresAt: body.expiresAt,
      consumedAt: body.consumedAt,
      clientLabel: body.clientLabel,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
