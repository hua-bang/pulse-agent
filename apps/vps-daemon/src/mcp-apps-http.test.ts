import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startVpsDaemon, type RunningVpsDaemon } from './server.js';

const daemons: RunningVpsDaemon[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (daemons.length > 0) {
    await daemons.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function startTestDaemon(): Promise<{ daemon: RunningVpsDaemon; token: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'pulse-vps-mcp-apps-'));
  tempDirs.push(dir);
  const token = 'test-admin-token';
  const daemon = await startVpsDaemon({
    host: '127.0.0.1',
    port: 0,
    token,
    dataDir: dir,
    writeRuntimeDescriptor: false,
  });
  daemons.push(daemon);
  return { daemon, token };
}

describe('vps-daemon MCP Apps HTTP routes', () => {
  it('serves /v1/mcp-app-sandbox without auth and enforces CSP header validation', async () => {
    const { daemon } = await startTestDaemon();

    const res = await fetch(`${daemon.url}/v1/mcp-app-sandbox`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    const html = await res.text();
    expect(html).toContain('ui/notifications/sandbox-proxy-ready');
    expect(html).toContain('allow-scripts allow-forms');

    const custom = await fetch(
      `${daemon.url}/v1/mcp-app-sandbox?csp=${encodeURIComponent("default-src 'none'; script-src 'unsafe-inline'")}`,
    );
    expect(custom.headers.get('content-security-policy')).toBe(
      "default-src 'none'; script-src 'unsafe-inline'",
    );
  });

  it('returns empty entrypoints when no MCP config exists and blocks viewer call-tool', async () => {
    const { daemon, token } = await startTestDaemon();

    const epRes = await fetch(`${daemon.url}/v1/mcp-apps/entrypoints?workspaceId=ws-1`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(epRes.status).toBe(200);
    expect(await epRes.json()).toEqual({ ok: true, value: [] });

    // Viewer share token cannot call MCP App tools
    const shareRes = await fetch(`${daemon.url}/v1/shares`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-1', role: 'viewer', label: 'Guest' }),
    });
    const shareBody = (await shareRes.json()) as { share: { token: string } };
    const viewerToken = shareBody.share.token;

    const denied = await fetch(`${daemon.url}/v1/mcp-apps/call-tool`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${viewerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-1', serverName: 'demo', toolName: 'run', args: {} }),
    });
    expect(denied.status).toBe(403);

    const openDenied = await fetch(`${daemon.url}/v1/mcp-apps/open-entrypoint`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${viewerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-1', serverName: 'demo', toolName: 'open' }),
    });
    expect(openDenied.status).toBe(403);
  });
});
