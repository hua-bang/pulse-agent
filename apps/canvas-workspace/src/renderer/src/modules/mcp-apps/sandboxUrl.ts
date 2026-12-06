type SandboxUrlResolver = (csp: string) => string;

const defaultResolver: SandboxUrlResolver = (csp) =>
  `pulse-mcp-app://sandbox/index.html?csp=${encodeURIComponent(csp)}`;

let currentResolver: SandboxUrlResolver = defaultResolver;

/**
 * Override the MCP App sandbox iframe URL resolver in non-Electron hosts
 * (e.g., Web/H5 pointing to `${endpoint}/v1/mcp-app-sandbox?csp=...`).
 */
export function setMcpAppSandboxUrlResolver(resolver: SandboxUrlResolver | null): void {
  currentResolver = resolver ?? defaultResolver;
}

export function resolveMcpAppSandboxUrl(csp: string): string {
  return currentResolver(csp);
}
