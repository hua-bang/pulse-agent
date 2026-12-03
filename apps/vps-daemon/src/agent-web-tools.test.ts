import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  fetchWebPage,
  htmlToReadableText,
  isPrivateOrLoopbackHost,
  parseDuckDuckGoHtml,
  resolveVpsMcpConfigPaths,
  searchWeb,
} from './agent-web-tools.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe('vps-daemon web tools & MCP config isolation', () => {
  it('identifies loopback and private network hosts', () => {
    expect(isPrivateOrLoopbackHost('localhost')).toBe(true);
    expect(isPrivateOrLoopbackHost('127.0.0.1')).toBe(true);
    expect(isPrivateOrLoopbackHost('192.168.1.5')).toBe(true);
    expect(isPrivateOrLoopbackHost('10.0.0.8')).toBe(true);
    expect(isPrivateOrLoopbackHost('169.254.169.254')).toBe(true);
    expect(isPrivateOrLoopbackHost('example.com')).toBe(false);
    expect(isPrivateOrLoopbackHost('8.8.8.8')).toBe(false);
  });

  it('extracts readable text from HTML and blocks private URLs for non-admin guests', async () => {
    const parsed = htmlToReadableText(
      '<html><head><title>Pulse &amp; Docs</title><style>body{color:red}</style></head><body><script>alert(1)</script><h1>Hello</h1><p>World &quot;ok&quot;</p></body></html>',
    );
    expect(parsed.title).toBe('Pulse & Docs');
    expect(parsed.text).toContain('Hello');
    expect(parsed.text).toContain('World "ok"');
    expect(parsed.text).not.toContain('alert(1)');

    const blocked = await fetchWebPage('http://192.168.1.10:4770/v1/meta', { isAdmin: false });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain('admin');

    const ok = await fetchWebPage('https://example.com/article', {
      isAdmin: false,
      fetchImpl: async () =>
        new Response('<html><head><title>Test</title></head><body><p>Summary body</p></body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    });
    expect(ok.ok).toBe(true);
    expect(ok.title).toBe('Test');
    expect(ok.content).toContain('Summary body');
  });

  it('parses DuckDuckGo HTML results and supports Tavily when configured', async () => {
    const ddgHtml = `
      <div class="result">
        <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fpulse">Pulse Canvas Docs</a>
        <a class="result__snippet">Build visual AI workspaces.</a>
      </div>
    `;
    const items = parseDuckDuckGoHtml(ddgHtml, 5);
    expect(items).toEqual([
      { title: 'Pulse Canvas Docs', url: 'https://example.com/pulse', snippet: 'Build visual AI workspaces.' },
    ]);

    const res = await searchWeb('pulse canvas', {
      tavilyApiKey: 'test-key',
      fetchImpl: async (url) => {
        expect(String(url)).toBe('https://api.tavily.com/search');
        return new Response(
          JSON.stringify({
            results: [{ title: 'Tavily Result', url: 'https://pulse.dev', content: 'Fast search' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    expect(res.ok).toBe(true);
    expect(res.provider).toBe('tavily');
    expect(res.results[0]?.url).toBe('https://pulse.dev');
  });

  it('isolates MCP config paths by admin vs collaborator vs viewer/editor', async () => {
    const dataDir = await makeTempDir('pulse-mcp-data-');
    const workDir = await makeTempDir('pulse-mcp-work-');
    const globalMcp = join(dataDir, 'mcp.json');
    const wsMcp = join(dataDir, 'workspaces', 'ws-1', 'mcp.json');
    const projMcp = join(workDir, '.pulse-coder', 'mcp.json');

    await mkdir(join(dataDir, 'workspaces', 'ws-1'), { recursive: true });
    await mkdir(join(workDir, '.pulse-coder'), { recursive: true });
    await writeFile(globalMcp, '{"servers":{}}', 'utf-8');
    await writeFile(wsMcp, '{"servers":{}}', 'utf-8');
    await writeFile(projMcp, '{"servers":{}}', 'utf-8');

    expect(
      resolveVpsMcpConfigPaths({ dataDir, workDir, workspaceId: 'ws-1', isAdmin: true }),
    ).toEqual([globalMcp, wsMcp, projMcp]);

    expect(
      resolveVpsMcpConfigPaths({
        dataDir,
        workDir,
        workspaceId: 'ws-1',
        isAdmin: false,
        shareRole: 'collaborator',
      }),
    ).toEqual([projMcp]);

    expect(
      resolveVpsMcpConfigPaths({
        dataDir,
        workDir,
        workspaceId: 'ws-1',
        isAdmin: false,
        shareRole: 'editor',
      }),
    ).toEqual([]);

    expect(
      resolveVpsMcpConfigPaths({
        dataDir,
        workDir,
        workspaceId: 'ws-1',
        isAdmin: false,
        shareRole: 'viewer',
      }),
    ).toEqual([]);
  });
});
