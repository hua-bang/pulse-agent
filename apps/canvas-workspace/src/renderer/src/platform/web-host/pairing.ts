import { normalizeEndpoint, type WebHostStoredCredentials } from './types';

export interface PairingUrlInput {
  code: string;
  endpoint: string;
}

export function detectClientDeviceLabel(userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : ''): string {
  const ua = userAgent || '';
  const device = /iPhone/i.test(ua)
    ? 'iPhone'
    : /iPad/i.test(ua)
      ? 'iPad'
      : /Android/i.test(ua)
        ? 'Android'
        : /Macintosh/i.test(ua)
          ? 'Mac'
          : /Windows/i.test(ua)
            ? 'Windows'
            : 'Web';
  const browser = /MicroMessenger/i.test(ua)
    ? 'WeChat'
    : /Edg\//i.test(ua)
      ? 'Edge'
      : /CriOS|Chrome\//i.test(ua)
        ? 'Chrome'
        : /FxiOS|Firefox\//i.test(ua)
          ? 'Firefox'
          : /Safari\//i.test(ua)
            ? 'Safari'
            : 'Browser';
  return `${device} · ${browser}`;
}

export function readPairingCodeFromUrl(): PairingUrlInput | null {
  try {
    const url = new URL(window.location.href);
    const hashParams = new URLSearchParams(url.hash.replace(/^#/, ''));
    const code = (url.searchParams.get('pair') ?? hashParams.get('pair') ?? '').trim();
    if (!code) return null;
    const endpoint = (url.searchParams.get('endpoint') ?? hashParams.get('endpoint') ?? '').trim();

    for (const key of ['pair', 'endpoint']) {
      url.searchParams.delete(key);
      hashParams.delete(key);
    }
    const nextHash = hashParams.toString();
    url.hash = nextHash ? `#${nextHash}` : '';
    window.history.replaceState(null, '', url.toString());
    return { code, endpoint };
  } catch {
    return null;
  }
}

export function extractPairingInput(raw: string): PairingUrlInput | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const urlMatch = trimmed.match(/https?:\/\/[^\s"'<>]*[?&#]pair=[^\s"'<>]+/i);
  const candidateUrl = urlMatch ? urlMatch[0] : /^https?:\/\//i.test(trimmed) ? trimmed : null;
  if (candidateUrl) {
    try {
      const parsed = new URL(candidateUrl);
      const hashParams = new URLSearchParams(parsed.hash.replace(/^#/, ''));
      const code = (parsed.searchParams.get('pair') ?? hashParams.get('pair') ?? '').trim();
      if (!code) return null;
      const explicitEndpoint = (
        parsed.searchParams.get('endpoint') ??
        hashParams.get('endpoint') ??
        ''
      ).trim();
      const sameOrigin = typeof window !== 'undefined' && parsed.origin === window.location.origin;
      return {
        code,
        endpoint: explicitEndpoint || (sameOrigin ? '' : parsed.origin),
      };
    } catch {
      return null;
    }
  }
  const codeMatch = trimmed.match(/(?<![A-Za-z0-9_-])(pair_[A-Za-z0-9_-]{8,})(?![A-Za-z0-9_-])/);
  if (codeMatch) {
    return { code: codeMatch[1], endpoint: '' };
  }
  return null;
}

export async function exchangePairingCode(
  input: PairingUrlInput,
): Promise<{ ok: true; creds: WebHostStoredCredentials } | { ok: false; error: string }> {
  let savedLang: string | null = null;
  try {
    savedLang = typeof localStorage !== 'undefined' ? localStorage.getItem('pulse-canvas.language') : null;
  } catch {
    savedLang = null;
  }
  const isZh = savedLang
    ? savedLang.toLowerCase().startsWith('zh')
    : typeof navigator !== 'undefined' && navigator.language.toLowerCase().startsWith('zh');
  const endpoint = normalizeEndpoint(input.endpoint);
  const code = input.code.trim();
  if (!code) {
    return {
      ok: false,
      error: isZh ? '缺少配对码，请重新扫码。' : 'Missing pairing code. Scan the QR code again.',
    };
  }
  try {
    const res = await fetch(`${endpoint}/v1/pairing/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code,
        clientLabel: detectClientDeviceLabel(),
      }),
      signal: AbortSignal.timeout(8_000),
    });
    const body = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      token?: string;
      code?: string;
      message?: string;
    };
    if (res.status === 429 || body.code === 'rate_limited') {
      return {
        ok: false,
        error: isZh
          ? '配对尝试过于频繁，请 1 分钟后再试。'
          : 'Too many pairing attempts. Try again in a minute.',
      };
    }
    if (res.status === 401 || !res.ok || !body.ok || typeof body.token !== 'string' || !body.token.trim()) {
      return {
        ok: false,
        error: isZh
          ? '二维码已失效或已被使用，请在电脑端点击「刷新二维码」后重新扫码。'
          : 'Pairing QR code expired or was already used. Refresh the QR code on desktop and scan again.',
      };
    }
    return {
      ok: true,
      creds: {
        endpoint,
        token: body.token.trim(),
      },
    };
  } catch (err) {
    const isNetworkOrTimeout =
      err instanceof TypeError ||
      (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError'));
    return {
      ok: false,
      error:
        !isNetworkOrTimeout && err instanceof Error && err.message
          ? err.message
          : isZh
            ? '无法连接到宿主机，请确认处于同一局域网或已开启 Tailscale。'
            : 'Unable to reach host daemon. Check your network or Tailscale connection.',
    };
  }
}
