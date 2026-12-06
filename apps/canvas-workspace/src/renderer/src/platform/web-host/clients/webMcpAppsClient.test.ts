import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveMcpAppSandboxUrl, setMcpAppSandboxUrlResolver } from '../../../modules/mcp-apps/sandboxUrl';
import { createWebMcpAppsClient } from './webMcpAppsClient';

afterEach(() => {
  setMcpAppSandboxUrlResolver(null);
  vi.restoreAllMocks();
});

describe('createWebMcpAppsClient & sandboxUrl', () => {
  it('resolves default Electron protocol and Web Host daemon sandbox URLs', () => {
    expect(resolveMcpAppSandboxUrl("default-src 'none'")).toBe(
      `pulse-mcp-app://sandbox/index.html?csp=${encodeURIComponent("default-src 'none'")}`,
    );
    setMcpAppSandboxUrlResolver(
      (csp) => `https://vps.example.com/v1/mcp-app-sandbox?csp=${encodeURIComponent(csp)}`,
    );
    expect(resolveMcpAppSandboxUrl("default-src 'none'")).toBe(
      `https://vps.example.com/v1/mcp-app-sandbox?csp=${encodeURIComponent("default-src 'none'")}`,
    );
  });

  it('calls /v1/mcp-apps/* endpoints with Bearer token and scope workspaceId', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        ok: true,
        value: [
          {
            serverName: 'demo',
            toolName: 'open_app',
            resourceUri: 'ui://demo',
            title: 'Demo App',
            kind: 'global',
          },
        ],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createWebMcpAppsClient(
      {
        endpoint: 'http://127.0.0.1:4770',
        token: 'tok-123',
        role: 'admin',
        senderName: 'Test',
        clientId: 'cli-1',
      },
      () => 'ws-1',
    );

    const res = await client.listEntrypoints({ kind: 'workspace', workspaceId: 'ws-1' }, 'global');
    expect(res.ok).toBe(true);
    expect(res.value).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:4770/v1/mcp-apps/entrypoints?workspaceId=ws-1&kind=global',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer tok-123' }),
      }),
    );
  });
});
