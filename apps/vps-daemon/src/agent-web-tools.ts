import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ShareRole } from './shares.js';
import { GLOBAL_CHAT_SCOPE_ID } from './shares.js';

const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_CHARS = 12_000;
const MAX_SEARCH_RESULTS = 8;

const USER_AGENT = 'PulseCanvasAgent/1.0 (+https://github.com/hua-bang/pulse-agent)';

export function isPrivateOrLoopbackHost(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if (host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:')) return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ipv4) return false;
  const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
  if (a === 127 || a === 10 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, num) => {
      const code = Number(num);
      return Number.isFinite(code) && code > 0 && code < 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

export function htmlToReadableText(html: string): { title: string; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim() : '';
  const stripped = html
    .replace(/<(script|style|noscript|svg|head)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|div|li|tr|h[1-6]|br|section|article)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  const text = decodeHtmlEntities(stripped)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  return { title, text };
}

export interface WebFetchResult {
  ok: boolean;
  url: string;
  status?: number;
  title?: string;
  content?: string;
  truncated?: boolean;
  error?: string;
}

export async function fetchWebPage(
  rawUrl: string,
  options: {
    isAdmin?: boolean;
    maxChars?: number;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<WebFetchResult> {
  const urlStr = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    return { ok: false, url: urlStr, error: 'Invalid URL.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, url: urlStr, error: 'Only http:// and https:// URLs are supported.' };
  }
  if (!options.isAdmin && isPrivateOrLoopbackHost(parsed.hostname)) {
    return { ok: false, url: urlStr, error: 'Access to private or loopback network URLs requires admin access.' };
  }

  const maxChars = Math.min(32_000, Math.max(500, options.maxChars ?? DEFAULT_MAX_CHARS));
  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutSignal = AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

  try {
    const res = await fetchFn(parsed.toString(), {
      method: 'GET',
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,text/markdown,text/plain,application/json;q=0.9,*/*;q=0.5',
      },
      redirect: 'follow',
      signal,
    });
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    const rawText = await res.text();
    if (!res.ok) {
      return { ok: false, url: res.url || parsed.toString(), status: res.status, error: `HTTP ${res.status}` };
    }
    if (contentType.includes('html') || rawText.trimStart().startsWith('<!') || rawText.includes('<html')) {
      const { title, text } = htmlToReadableText(rawText);
      const truncated = text.length > maxChars;
      return {
        ok: true,
        url: res.url || parsed.toString(),
        status: res.status,
        ...(title ? { title } : {}),
        content: truncated ? `${text.slice(0, maxChars)}\n...[truncated]` : text,
        truncated,
      };
    }
    const truncated = rawText.length > maxChars;
    return {
      ok: true,
      url: res.url || parsed.toString(),
      status: res.status,
      content: truncated ? `${rawText.slice(0, maxChars)}\n...[truncated]` : rawText,
      truncated,
    };
  } catch (err) {
    return {
      ok: false,
      url: parsed.toString(),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface WebSearchItem {
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchResult {
  ok: boolean;
  query: string;
  provider?: string;
  results: WebSearchItem[];
  error?: string;
}

export function parseDuckDuckGoHtml(html: string, limit: number): WebSearchItem[] {
  const results: WebSearchItem[] = [];
  const blockRe = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>([\s\S]*?)(?=<a[^>]+class="[^"]*result__a[^"]*"|$)/gi;
  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(html)) !== null && results.length < limit) {
    let href = decodeHtmlEntities(match[1]).trim();
    if (href.startsWith('//')) href = `https:${href}`;
    try {
      const u = new URL(href, 'https://html.duckduckgo.com');
      const uddg = u.searchParams.get('uddg');
      if (uddg) href = uddg;
    } catch {
      // Keep raw href if URL parsing fails.
    }
    const title = decodeHtmlEntities(match[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    const snippetMatch = /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i.exec(match[3]);
    const snippet = snippetMatch
      ? decodeHtmlEntities(snippetMatch[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
      : '';
    if (title && /^https?:\/\//i.test(href)) {
      results.push({ title, url: href, snippet });
    }
  }
  return results;
}

export async function searchWeb(
  rawQuery: string,
  options: {
    limit?: number;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
    tavilyApiKey?: string;
  } = {},
): Promise<WebSearchResult> {
  const query = rawQuery.trim();
  if (!query) return { ok: false, query, results: [], error: 'Search query cannot be empty.' };
  const limit = Math.min(MAX_SEARCH_RESULTS, Math.max(1, options.limit ?? 5));
  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutSignal = AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  const tavilyKey = (options.tavilyApiKey ?? process.env.TAVILY_API_KEY ?? '').trim();

  if (tavilyKey) {
    try {
      const res = await fetchFn('https://api.tavily.com/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_key: tavilyKey, query, max_results: limit }),
        signal,
      });
      if (res.ok) {
        const body = (await res.json()) as {
          results?: Array<{ title?: string; url?: string; content?: string }>;
        };
        const results: WebSearchItem[] = (body.results ?? [])
          .filter((r) => r?.url && r?.title)
          .slice(0, limit)
          .map((r) => ({
            title: String(r.title).trim(),
            url: String(r.url).trim(),
            snippet: String(r.content ?? '').trim().slice(0, 400),
          }));
        return { ok: true, query, provider: 'tavily', results };
      }
    } catch {
      // Fall through to DuckDuckGo HTML search if Tavily fails.
    }
  }

  try {
    const res = await fetchFn(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
      method: 'GET',
      headers: { 'User-Agent': USER_AGENT, Accept: 'text/html' },
      signal,
    });
    if (!res.ok) {
      return { ok: false, query, provider: 'duckduckgo', results: [], error: `Search returned HTTP ${res.status}` };
    }
    const html = await res.text();
    const results = parseDuckDuckGoHtml(html, limit);
    return { ok: true, query, provider: 'duckduckgo', results };
  } catch (err) {
    return {
      ok: false,
      query,
      provider: 'duckduckgo',
      results: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function sanitizeWsKey(value: string): string {
  return value.trim().replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'default';
}

/**
 * Resolves existing MCP config paths for a vps-daemon turn.
 * Privacy invariant:
 * - `admin` loads global `<dataDir>/mcp.json` + workspace MCP configs.
 * - `collaborator` loads project `<workDir>/.pulse-coder/mcp.json` only.
 * - `viewer` / `editor` load no MCP servers.
 */
export function resolveVpsMcpConfigPaths(options: {
  dataDir: string;
  workDir: string;
  workspaceId: string;
  isAdmin: boolean;
  shareRole?: ShareRole;
}): string[] {
  const { dataDir, workDir, workspaceId, isAdmin, shareRole } = options;
  const candidates: string[] = [];
  if (isAdmin) {
    candidates.push(join(dataDir, 'mcp.json'));
    if (workspaceId && workspaceId !== GLOBAL_CHAT_SCOPE_ID) {
      candidates.push(join(dataDir, 'workspaces', sanitizeWsKey(workspaceId), 'mcp.json'));
    }
    if (workDir) {
      candidates.push(join(workDir, '.pulse-coder', 'mcp.json'));
    }
  } else if (shareRole === 'collaborator' && workDir) {
    candidates.push(join(workDir, '.pulse-coder', 'mcp.json'));
  }
  return Array.from(new Set(candidates)).filter((p) => existsSync(p));
}
