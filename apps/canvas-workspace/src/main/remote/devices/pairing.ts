import type {
  DevicePairingCreateResult,
  DevicePairingStatusResult,
  DevicePairingTarget,
} from '../../../shared/api/remote-vps';
import { resolveRemoteTargetFromConfig } from '../client';
import { resolveRemoteToken } from '../config';
import { collectOwnedSshEntries, toDeviceWorkspaceConfigDto } from './index';
import { getLocalHostStatus } from '../local-host';

export function isLoopbackUrl(url: string | undefined): boolean {
  if (!url) return true;
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?/i.test(url.trim());
}

export function buildPairingUrls(params: {
  code: string;
  httpsUrl?: string;
  directIpUrl?: string;
  lanEndpoint?: string;
  remoteEndpoint?: string;
}): { qrUrl?: string; lanUrl?: string; tailscaleUrl?: string; endpoint?: string } {
  const qs = `/?pair=${encodeURIComponent(params.code)}`;
  const clean = (u?: string) => u?.trim().replace(/\/+$/, '') || undefined;
  const httpsBase = clean(params.httpsUrl);
  const directTsBase = clean(params.directIpUrl);
  const lanBase = clean(params.lanEndpoint);
  const remoteBase = clean(params.remoteEndpoint);

  const tailscaleBase = httpsBase || directTsBase;
  const primaryBase =
    httpsBase ||
    directTsBase ||
    (remoteBase && !isLoopbackUrl(remoteBase) ? remoteBase : undefined) ||
    (lanBase && !isLoopbackUrl(lanBase) ? lanBase : undefined);

  return {
    ...(primaryBase ? { qrUrl: `${primaryBase}${qs}`, endpoint: primaryBase } : {}),
    ...(lanBase && !isLoopbackUrl(lanBase) ? { lanUrl: `${lanBase}${qs}` } : {}),
    ...(tailscaleBase ? { tailscaleUrl: `${tailscaleBase}${qs}` } : {}),
  };
}

async function resolvePairingEndpoint(target: DevicePairingTarget): Promise<
  | {
      ok: true;
      apiBase: string;
      token: string;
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
      apiBase: status.localUrl,
      token: status.token,
      httpsUrl: status.tailscale?.httpsUrl,
      directIpUrl: status.tailscale?.directIpUrl,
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

    const urls = buildPairingUrls({
      code: body.code,
      httpsUrl: resolved.httpsUrl,
      directIpUrl: resolved.directIpUrl,
      lanEndpoint: resolved.lanEndpoint,
      remoteEndpoint: resolved.remoteEndpoint,
    });
    if (!urls.qrUrl) {
      return {
        ok: false,
        error:
          target.kind === 'local'
            ? '未能检测到可用的局域网或 Tailscale 地址。'
            : '该服务器尚未检测到 Tailscale 或公网访问地址，请先在服务器启用 Tailscale 后重试。',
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
