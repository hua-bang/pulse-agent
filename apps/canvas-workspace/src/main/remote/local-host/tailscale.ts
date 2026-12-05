import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { promisify } from 'node:util';
import type { TailscaleHostInfo } from '../../../shared/api/remote-vps';

const execFileAsync = promisify(execFile);

const MACOS_TAILSCALE_PATHS = [
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
  '/opt/homebrew/bin/tailscale',
  '/usr/local/bin/tailscale',
];

const MAX_PORT_PROBES = 10;
const RESERVED_PORTS = new Set([80, 443, 8443]);

export interface TailscaleExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code?: string | number | null;
}

export interface TailscaleDeps {
  exec?: (bin: string, args: string[], timeoutMs: number) => Promise<TailscaleExecResult>;
  fileExists?: (path: string) => boolean;
  isPortAvailable?: (port: number) => Promise<boolean>;
  platform?: NodeJS.Platform;
}

async function defaultExec(bin: string, args: string[], timeoutMs: number): Promise<TailscaleExecResult> {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
    });
    return { ok: true, stdout: stdout ?? '', stderr: stderr ?? '' };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: string | number; message?: string };
    return {
      ok: false,
      stdout: typeof e.stdout === 'string' ? e.stdout : '',
      stderr: typeof e.stderr === 'string' ? e.stderr : (e.message ?? ''),
      code: e.code ?? null,
    };
  }
}

export function isTcpPortAvailable(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.listen(port, host, () => {
      server.close(() => resolve(true));
    });
  });
}

export function resolveTailscaleBinary(deps: TailscaleDeps = {}): string {
  const platform = deps.platform ?? process.platform;
  const check = deps.fileExists ?? existsSync;
  if (platform === 'darwin') {
    for (const candidate of MACOS_TAILSCALE_PATHS) {
      if (check(candidate)) return candidate;
    }
  }
  return 'tailscale';
}

export interface ParsedServeEntry {
  port: number;
  proxyTarget?: string;
  pointsToLocalPort: boolean;
}

function normalizeProxyMatchesLocalPort(proxy: unknown, localPort: number): boolean {
  if (typeof proxy !== 'string') return false;
  const trimmed = proxy.trim().replace(/\/+$/, '');
  return (
    trimmed === `http://127.0.0.1:${localPort}` ||
    trimmed === `http://localhost:${localPort}` ||
    trimmed === `127.0.0.1:${localPort}` ||
    trimmed === `localhost:${localPort}`
  );
}

/**
 * Parse `tailscale serve status --json` into a map of occupied HTTPS ports
 * and whether each port already proxies to our local daemon (`localPort`).
 */
export function parseTailscaleServeStatus(
  rawJson: string,
  localPort: number,
): Map<number, ParsedServeEntry> {
  const entries = new Map<number, ParsedServeEntry>();
  let parsed: {
    TCP?: Record<string, { HTTPS?: boolean }>;
    Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>;
  };
  try {
    parsed = JSON.parse(rawJson) as typeof parsed;
  } catch {
    return entries;
  }
  if (!parsed || typeof parsed !== 'object') return entries;

  if (parsed.TCP && typeof parsed.TCP === 'object') {
    for (const portKey of Object.keys(parsed.TCP)) {
      const port = Number.parseInt(portKey, 10);
      if (Number.isFinite(port) && port > 0 && port < 65536) {
        entries.set(port, { port, pointsToLocalPort: false });
      }
    }
  }

  if (parsed.Web && typeof parsed.Web === 'object') {
    for (const [hostPort, webCfg] of Object.entries(parsed.Web)) {
      const match = /:(\d+)$/.exec(hostPort.trim());
      const port = match ? Number.parseInt(match[1], 10) : 443;
      if (!Number.isFinite(port) || port <= 0 || port >= 65536) continue;
      const rootProxy = webCfg?.Handlers?.['/']?.Proxy;
      const pointsToLocalPort = normalizeProxyMatchesLocalPort(rootProxy, localPort);
      entries.set(port, {
        port,
        ...(typeof rootProxy === 'string' ? { proxyTarget: rootProxy } : {}),
        pointsToLocalPort,
      });
    }
  }
  return entries;
}

export function extractTailscaleActivationUrl(text: string): string | undefined {
  const match = /https:\/\/login\.tailscale\.com\/[^\s"'<>]+/i.exec(text);
  return match?.[0];
}

export async function chooseTailscaleHttpsPort(options: {
  localPort: number;
  preferredPort?: number;
  serveEntries: Map<number, ParsedServeEntry>;
  isPortAvailable?: (port: number) => Promise<boolean>;
}): Promise<number | null> {
  const { localPort, preferredPort, serveEntries } = options;
  const checkPort = options.isPortAvailable ?? isTcpPortAvailable;

  // Reuse any existing Tailscale Serve port that already forwards to our localPort.
  for (const entry of serveEntries.values()) {
    if (entry.pointsToLocalPort && entry.port !== localPort && !RESERVED_PORTS.has(entry.port)) {
      return entry.port;
    }
  }

  const startPort =
    typeof preferredPort === 'number' &&
    Number.isFinite(preferredPort) &&
    preferredPort > 1024 &&
    preferredPort < 65535 &&
    preferredPort !== localPort &&
    !RESERVED_PORTS.has(preferredPort)
      ? Math.round(preferredPort)
      : localPort + 1;

  const candidates: number[] = [];
  for (let offset = 0; offset < MAX_PORT_PROBES; offset += 1) {
    const port = startPort + offset;
    if (port >= 65535 || port === localPort || RESERVED_PORTS.has(port)) continue;
    if (!candidates.includes(port)) candidates.push(port);
  }
  // If preferredPort was custom and busy, also include default localPort + 1 range.
  const defaultStart = localPort + 1;
  if (defaultStart !== startPort) {
    for (let offset = 0; offset < MAX_PORT_PROBES; offset += 1) {
      const port = defaultStart + offset;
      if (port >= 65535 || port === localPort || RESERVED_PORTS.has(port)) continue;
      if (!candidates.includes(port)) candidates.push(port);
    }
  }

  for (const candidate of candidates) {
    if (serveEntries.has(candidate)) continue;
    if (await checkPort(candidate)) {
      return candidate;
    }
  }
  return null;
}

interface ParsedStatus {
  BackendState?: string;
  Self?: {
    DNSName?: string;
    TailscaleIPs?: string[];
    Online?: boolean;
  };
}

function extractIpv4(ips: string[] | undefined): string | undefined {
  if (!Array.isArray(ips)) return undefined;
  return ips.find((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip.trim()))?.trim();
}

export async function getTailscaleHostStatus(
  localPort: number,
  preferredHttpsPort?: number,
  deps: TailscaleDeps = {},
): Promise<TailscaleHostInfo> {
  const exec = deps.exec ?? defaultExec;
  const bin = resolveTailscaleBinary(deps);
  const statusRes = await exec(bin, ['status', '--json'], 2_500);
  if (!statusRes.ok) {
    if (statusRes.code === 'ENOENT' || /not found|ENOENT/i.test(statusRes.stderr)) {
      return { state: 'not_installed' };
    }
    return {
      state: 'stopped',
      error: statusRes.stderr.trim() || 'Tailscale is not running.',
    };
  }

  let parsed: ParsedStatus;
  try {
    parsed = JSON.parse(statusRes.stdout) as ParsedStatus;
  } catch {
    return { state: 'stopped', error: 'Unable to parse Tailscale status.' };
  }

  const backend = parsed.BackendState ?? '';
  const dnsName = parsed.Self?.DNSName?.trim().replace(/\.$/, '') || undefined;
  const tailscaleIp = extractIpv4(parsed.Self?.TailscaleIPs);
  const directIpUrl = tailscaleIp ? `http://${tailscaleIp}:${localPort}` : undefined;

  if (backend === 'NeedsLogin' || backend === 'NoState' || backend === 'NeedsMachineAuth') {
    return { state: 'needs_login', dnsName, tailscaleIp, directIpUrl };
  }
  if (backend !== 'Running' || !dnsName) {
    return { state: 'stopped', dnsName, tailscaleIp, directIpUrl };
  }

  const serveRes = await exec(bin, ['serve', 'status', '--json'], 2_500);
  const serveEntries = serveRes.ok
    ? parseTailscaleServeStatus(serveRes.stdout, localPort)
    : new Map<number, ParsedServeEntry>();

  // Check preferred port first, then any port serving our localPort.
  const preferredEntry =
    preferredHttpsPort && serveEntries.get(preferredHttpsPort)?.pointsToLocalPort
      ? serveEntries.get(preferredHttpsPort)
      : undefined;
  const activeEntry =
    preferredEntry ??
    Array.from(serveEntries.values()).find(
      (entry) => entry.pointsToLocalPort && entry.port !== localPort && !RESERVED_PORTS.has(entry.port),
    );

  if (activeEntry) {
    return {
      state: 'serving',
      dnsName,
      tailscaleIp,
      httpsPort: activeEntry.port,
      httpsUrl: `https://${dnsName}:${activeEntry.port}`,
      directIpUrl,
    };
  }

  return {
    state: 'ready',
    dnsName,
    tailscaleIp,
    directIpUrl,
  };
}

export async function enableTailscaleHttps(
  localPort: number,
  preferredHttpsPort?: number,
  deps: TailscaleDeps = {},
): Promise<TailscaleHostInfo> {
  const exec = deps.exec ?? defaultExec;
  const bin = resolveTailscaleBinary(deps);
  const current = await getTailscaleHostStatus(localPort, preferredHttpsPort, deps);
  if (current.state !== 'ready') {
    return current;
  }

  const serveStatus = await exec(bin, ['serve', 'status', '--json'], 2_500);
  const serveEntries = serveStatus.ok
    ? parseTailscaleServeStatus(serveStatus.stdout, localPort)
    : new Map<number, ParsedServeEntry>();

  const tried = new Set<number>();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const port = await chooseTailscaleHttpsPort({
      localPort,
      preferredPort: attempt === 0 ? preferredHttpsPort : undefined,
      serveEntries,
      isPortAvailable: async (candidate) => {
        if (tried.has(candidate)) return false;
        return (deps.isPortAvailable ?? isTcpPortAvailable)(candidate);
      },
    });
    if (!port) {
      return {
        ...current,
        state: 'ready',
        error: `No available port found near ${localPort + 1} for Tailscale HTTPS.`,
      };
    }
    tried.add(port);

    const res = await exec(
      bin,
      ['serve', '--bg', `--https=${port}`, `http://127.0.0.1:${localPort}`],
      8_000,
    );
    const combinedOutput = `${res.stdout}\n${res.stderr}`.trim();
    if (res.ok) {
      return {
        state: 'serving',
        dnsName: current.dnsName,
        tailscaleIp: current.tailscaleIp,
        httpsPort: port,
        httpsUrl: current.dnsName ? `https://${current.dnsName}:${port}` : undefined,
        directIpUrl: current.directIpUrl,
      };
    }

    const activationUrl = extractTailscaleActivationUrl(combinedOutput);
    if (activationUrl) {
      return {
        state: 'needs_serve_activation',
        dnsName: current.dnsName,
        tailscaleIp: current.tailscaleIp,
        directIpUrl: current.directIpUrl,
        activationUrl,
      };
    }

    if (/address already in use|port.*in use|already serving|bind:/i.test(combinedOutput)) {
      serveEntries.set(port, { port, pointsToLocalPort: false });
      continue;
    }

    return {
      ...current,
      state: 'ready',
      error: combinedOutput || `Failed to enable Tailscale HTTPS on port ${port}.`,
    };
  }

  return {
    ...current,
    state: 'ready',
    error: `All probed ports near ${localPort + 1} conflicted while starting Tailscale HTTPS.`,
  };
}

export async function disableTailscaleHttps(
  httpsPort: number,
  deps: TailscaleDeps = {},
): Promise<boolean> {
  if (!Number.isFinite(httpsPort) || httpsPort <= 1024 || RESERVED_PORTS.has(httpsPort)) {
    return false;
  }
  const exec = deps.exec ?? defaultExec;
  const bin = resolveTailscaleBinary(deps);
  const res = await exec(bin, ['serve', `--https=${Math.round(httpsPort)}`, 'off'], 5_000);
  return res.ok;
}
