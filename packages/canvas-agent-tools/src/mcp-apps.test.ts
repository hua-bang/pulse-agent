import { describe, expect, it } from 'vitest';
import {
  createMcpAppSandboxResponse,
  listMcpAppEntrypoints,
  listMcpAppEntrypointsOfKind,
  MCP_APP_SANDBOX_DEFAULT_CSP,
  resolveMcpAppSandboxCsp,
} from './mcp-apps.js';

describe('@pulse-coder/canvas-agent-tools/mcp-apps', () => {
  it('builds sandbox HTML response with validated CSP header', async () => {
    const res = createMcpAppSandboxResponse('https://example.com/v1/mcp-app-sandbox');
    expect(res.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('Content-Security-Policy')).toBe(MCP_APP_SANDBOX_DEFAULT_CSP);
    const html = await res.text();
    expect(html).toContain('ui/notifications/sandbox-proxy-ready');
    expect(html).toContain('allow-scripts allow-forms');

    // Reject CRLF injection in requested CSP
    expect(resolveMcpAppSandboxCsp("default-src 'none'\r\nX-Evil: 1")).toBe(
      MCP_APP_SANDBOX_DEFAULT_CSP,
    );
    expect(resolveMcpAppSandboxCsp("default-src 'self'")).toBe("default-src 'self'");
  });

  it('resolves and deduplicates MCP App entrypoints with node priority', () => {
    const apps = [
      {
        serverName: 'srv',
        toolName: 'open_board',
        resourceUri: 'ui://board',
        title: 'Board',
        entrypoints: [
          { namespace: 'openai/ui', type: 'global', options: {} },
          { namespace: 'pulse/ui', type: 'node', options: { nodeType: 'board', defaultSize: [900, 600] } },
        ],
      },
      {
        serverName: 'srv',
        toolName: 'open_chat_global',
        resourceUri: 'ui://chat',
        entrypoints: [{ namespace: 'openai/ui', type: 'global', options: {} }],
      },
      {
        serverName: 'srv',
        toolName: 'open_chat_thread',
        resourceUri: 'ui://chat',
        entrypoints: [{ namespace: 'openai/ui', type: 'thread', options: {} }],
      },
    ];

    const listings = listMcpAppEntrypoints(apps);
    expect(listings).toHaveLength(2);
    expect(listings[0]).toMatchObject({
      toolName: 'open_board',
      kind: 'node',
      nodeType: 'board',
      defaultSize: { width: 900, height: 600 },
    });
    expect(listings[1]).toMatchObject({ toolName: 'open_chat_global', kind: 'global' });

    const globals = listMcpAppEntrypointsOfKind(apps, 'global');
    expect(globals.map((g) => g.toolName)).toEqual(['open_board', 'open_chat_global']);
  });
});
