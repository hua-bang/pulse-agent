import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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

async function startTestDaemon(
  setup?: (dataDir: string) => Promise<void>,
): Promise<{ daemon: RunningVpsDaemon; token: string; dataDir: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'pulse-vps-mcp-apps-'));
  tempDirs.push(dir);
  if (setup) await setup(dir);
  const token = 'test-admin-token';
  const daemon = await startVpsDaemon({
    host: '127.0.0.1',
    port: 0,
    token,
    dataDir: dir,
    writeRuntimeDescriptor: false,
  });
  daemons.push(daemon);
  return { daemon, token, dataDir: dir };
}

/**
 * Minimal real stdio MCP server implementing MCP Apps (`_meta.ui.resourceUri`,
 * `_meta['pulse/ui']`, `resources/list`, `resources/read`, and `tools/call`).
 */
const REAL_STDIO_MCP_APP_SERVER = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}
rl.on('line', (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { return; }
  if (req.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'demo-app-server', version: '1.0.0' },
      },
    });
  } else if (req.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        tools: [
          {
            name: 'open_counter',
            description: 'Open interactive counter app',
            inputSchema: { type: 'object', properties: { step: { type: 'number' } } },
            _meta: {
              ui: { resourceUri: 'ui://demo/counter' },
              'pulse/ui': {
                entrypoints: [
                  { type: 'node', title: 'Counter Widget', nodeType: 'counter', defaultSize: [640, 420] },
                ],
              },
            },
          },
        ],
      },
    });
  } else if (req.method === 'resources/list') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        resources: [
          { uri: 'ui://demo/counter', name: 'Counter Widget', mimeType: 'text/html;profile=mcp-app' },
        ],
      },
    });
  } else if (req.method === 'resources/read') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        contents: [
          {
            uri: req.params?.uri || 'ui://demo/counter',
            mimeType: 'text/html;profile=mcp-app',
            text: '<!doctype html><html><body><h1 id="title">Counter MCP App</h1></body></html>',
          },
        ],
      },
    });
  } else if (req.method === 'tools/call') {
    const step = Number(req.params?.arguments?.step ?? 1);
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        content: [{ type: 'text', text: 'counter:' + step }],
        structuredContent: { count: step },
      },
    });
  } else if (req.id !== undefined) {
    send({ jsonrpc: '2.0', id: req.id, result: {} });
  }
});
`;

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

  it('runs a real stdio MCP App server end-to-end (entrypoints, open, resources, readResource, callTool)', async () => {
    const { daemon, token } = await startTestDaemon(async (dataDir) => {
      const serverScript = join(dataDir, 'demo-mcp-app.cjs');
      await writeFile(serverScript, REAL_STDIO_MCP_APP_SERVER, 'utf8');
      await writeFile(
        join(dataDir, 'mcp.json'),
        JSON.stringify({
          servers: {
            demo: {
              transport: 'stdio',
              command: process.execPath,
              args: [serverScript],
            },
          },
        }),
        'utf8',
      );
    });

    const authHeaders = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    // 1. Discover entrypoint from live stdio MCP server
    const epRes = await fetch(`${daemon.url}/v1/mcp-apps/entrypoints?workspaceId=ws-1`, {
      headers: authHeaders,
    });
    expect(epRes.status).toBe(200);
    const epBody = (await epRes.json()) as {
      ok: boolean;
      value: Array<{
        serverName: string;
        toolName: string;
        resourceUri: string;
        title: string;
        kind: string;
        nodeType?: string;
      }>;
    };
    expect(epBody.ok).toBe(true);
    expect(epBody.value).toHaveLength(1);
    expect(epBody.value[0]).toMatchObject({
      serverName: 'demo',
      toolName: 'open_counter',
      resourceUri: 'ui://demo/counter',
      title: 'Counter Widget',
      kind: 'node',
      nodeType: 'counter',
    });

    // 2. Open entrypoint -> returns full MCP CallToolResult envelope
    const openRes = await fetch(`${daemon.url}/v1/mcp-apps/open-entrypoint`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ workspaceId: 'ws-1', serverName: 'demo', toolName: 'open_counter' }),
    });
    expect(openRes.status).toBe(200);
    const openBody = (await openRes.json()) as {
      ok: boolean;
      value: { content?: Array<{ text?: string }>; structuredContent?: { count?: number } };
    };
    expect(openBody.ok).toBe(true);
    expect(openBody.value.structuredContent).toEqual({ count: 1 });

    // 3. List resources
    const listRes = await fetch(
      `${daemon.url}/v1/mcp-apps/resources?workspaceId=ws-1&serverName=demo`,
      { headers: authHeaders },
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      ok: boolean;
      value: { resources: Array<{ uri: string; mimeType?: string }> };
    };
    expect(listBody.ok).toBe(true);
    expect(listBody.value.resources[0]?.uri).toBe('ui://demo/counter');

    // 4. Read ui:// resource HTML
    const readRes = await fetch(`${daemon.url}/v1/mcp-apps/resource`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        workspaceId: 'ws-1',
        serverName: 'demo',
        uri: 'ui://demo/counter',
      }),
    });
    expect(readRes.status).toBe(200);
    const readBody = (await readRes.json()) as {
      ok: boolean;
      value: { contents: Array<{ mimeType: string; text: string }> };
    };
    expect(readBody.ok).toBe(true);
    expect(readBody.value.contents[0]?.mimeType).toBe('text/html;profile=mcp-app');
    expect(readBody.value.contents[0]?.text).toContain('Counter MCP App');

    // 5. Call MCP tool with custom arguments
    const callRes = await fetch(`${daemon.url}/v1/mcp-apps/call-tool`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        workspaceId: 'ws-1',
        serverName: 'demo',
        toolName: 'open_counter',
        args: { step: 7 },
      }),
    });
    expect(callRes.status).toBe(200);
    const callBody = (await callRes.json()) as {
      ok: boolean;
      value: { structuredContent?: { count?: number }; content?: Array<{ text?: string }> };
    };
    expect(callBody.ok).toBe(true);
    expect(callBody.value.structuredContent).toEqual({ count: 7 });
  }, 15_000);
});
