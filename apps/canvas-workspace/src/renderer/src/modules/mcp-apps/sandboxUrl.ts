type SandboxUrlResolver = (csp: string) => string;

const GLOBAL_KEY = '__pulseMcpAppSandboxUrlResolver__';

const defaultResolver: SandboxUrlResolver = (csp) =>
  `pulse-mcp-app://sandbox/index.html?csp=${encodeURIComponent(csp)}`;

/**
 * Override the MCP App sandbox iframe URL resolver in non-Electron hosts
 * (e.g., Web/H5 pointing to `${endpoint}/v1/mcp-app-sandbox?csp=...`).
 */
export function setMcpAppSandboxUrlResolver(resolver: SandboxUrlResolver | null): void {
  const host = globalThis as Record<string, unknown>;
  if (resolver) host[GLOBAL_KEY] = resolver;
  else delete host[GLOBAL_KEY];
}

export function resolveMcpAppSandboxUrl(csp: string): string {
  const host = globalThis as Record<string, unknown>;
  const custom = typeof host[GLOBAL_KEY] === 'function' ? (host[GLOBAL_KEY] as SandboxUrlResolver) : null;
  return (custom ?? defaultResolver)(csp);
}
