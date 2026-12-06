/**
 * Host-neutral MCP Apps sandbox & entrypoint helpers shared by Electron Main
 * and `apps/vps-daemon` (for Web / H5 hosts).
 */

export type McpAppEntrypointKind = 'node' | 'global' | 'thread';

export interface McpAppEntrypointLike {
  namespace: string;
  type: string;
  options: Record<string, unknown>;
}

export interface McpAppToolDescriptorLike {
  serverName: string;
  toolName: string;
  resourceUri: string;
  title?: string;
  entrypoints?: McpAppEntrypointLike[];
}

export interface McpAppEntrypointListing {
  serverName: string;
  toolName: string;
  resourceUri: string;
  title: string;
  kind: McpAppEntrypointKind;
  nodeType?: string;
  defaultSize?: { width: number; height: number };
}

/** Runs inside the opaque app document; only node hosts enable observation. */
export const MCP_APP_VIEW_CONTEXT_SCRIPT = String.raw`(() => {
  let enabled = false;
  let timer;
  let previous = '';
  const visible = element => {
    if (!element || element.closest('[hidden], [aria-hidden="true"]')) return false;
    const style = getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    const rect = element.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0
      && rect.top < innerHeight && rect.left < innerWidth)) return false;
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      const ancestor = getComputedStyle(parent);
      if (ancestor.display === 'none' || ancestor.visibility === 'hidden' || ancestor.opacity === '0') return false;
      const clip = parent.getBoundingClientRect();
      if (/(auto|scroll|hidden|clip)/.test(ancestor.overflowY)
        && (rect.top >= clip.bottom || rect.bottom <= clip.top)) return false;
      if (/(auto|scroll|hidden|clip)/.test(ancestor.overflowX)
        && (rect.left >= clip.right || rect.right <= clip.left)) return false;
    }
    return true;
  };
  const capture = () => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const texts = [];
    let length = 0;
    let scanned = 0;
    while (walker.nextNode() && scanned++ < 5000 && length < 12000) {
      const node = walker.currentNode;
      const parent = node.parentElement;
      if (!parent || parent.closest('script, style, noscript, input, textarea') || !visible(parent)) continue;
      const text = node.textContent.trim();
      if (text) { texts.push(text); length += text.length; }
    }
    const fields = [...document.querySelectorAll('input, select, textarea')]
      .filter(element => visible(element) && !['password', 'hidden', 'file'].includes(element.type))
      .slice(0, 20).map(element => ({
        label: element.getAttribute('aria-label') || element.placeholder || element.name || element.tagName,
        value: String(element.value).slice(0, 200),
      }));
    const text = JSON.stringify({ visibleText: texts.join('\n').slice(0, 12000), fields });
    if (text === previous) return;
    previous = text;
    window.parent.postMessage({
      type: 'pulse-mcp-app-host-event', action: 'context',
      context: { content: [{ type: 'text', text }] },
    }, '*');
  };
  const queue = () => {
    if (!enabled || timer) return;
    timer = setTimeout(() => { timer = undefined; capture(); }, 300);
  };
  window.addEventListener('message', event => {
    if (event.source !== window.parent || event.data?.method !== 'pulse/observe-context' || enabled) return;
    enabled = true;
    new MutationObserver(queue).observe(document.body, {
      subtree: true, childList: true, characterData: true, attributes: true,
    });
    queue();
  });
  window.addEventListener('input', queue, true);
  window.addEventListener('change', queue, true);
  window.addEventListener('scroll', queue, true);
  window.addEventListener('resize', queue);
})();`;

export const MCP_APP_SANDBOX_DEFAULT_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data:',
  'media-src blob:',
  'connect-src data:',
  "frame-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

export const MCP_APP_SANDBOX_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>MCP App Sandbox</title></head>
<body style="margin:0;background:transparent">
<script>(() => {
  const inner = document.createElement('iframe');
  inner.style.cssText = 'display:block;width:100%;height:100vh;border:0;background:transparent';
  inner.setAttribute('sandbox', 'allow-scripts allow-forms');
  // The app has an opaque origin, so a self/src allowlist cannot match it.
  inner.setAttribute('allow', 'clipboard-write *');
  document.body.appendChild(inner);
  const proxyReady = 'ui/notifications/sandbox-proxy-ready';
  const resourceReady = 'ui/notifications/sandbox-resource-ready';
  const viewContextScript = '<script>' + ${JSON.stringify(MCP_APP_VIEW_CONTEXT_SCRIPT)} + '<' + '/script>';
  const hostControls = "<script data-pulse-mcp-app-host-controls>(()=>{const installStorage=name=>{try{window[name].length;return}catch{}const data=new Map(),storage={get length(){return data.size},key:index=>[...data.keys()][index]??null,getItem:key=>data.get(String(key))??null,setItem:(key,value)=>data.set(String(key),String(value)),removeItem:key=>data.delete(String(key)),clear:()=>data.clear()};Object.defineProperty(window,name,{configurable:true,value:storage})};installStorage('localStorage');installStorage('sessionStorage');const send=action=>window.parent.postMessage({type:'pulse-mcp-app-host-event',action},'*');window.addEventListener('keydown',event=>{if(event.key==='Escape')send('escape')},true);window.addEventListener('pointerdown',()=>send('activate'),true);window.addEventListener('focusin',()=>send('activate'),true)})();<\\/script>";
  const notifyReady = () => window.parent.postMessage({ jsonrpc: '2.0', method: proxyReady, params: {} }, '*');
  window.addEventListener('message', (event) => {
    if (event.source === window.parent) {
      if (event.data?.method === resourceReady) {
        if (typeof event.data.params?.html === 'string') inner.srcdoc = event.data.params.html + hostControls + viewContextScript;
      } else if (event.data?.method === 'pulse/sandbox-probe') {
        notifyReady();
      } else {
        inner.contentWindow?.postMessage(event.data, '*');
      }
      return;
    }
    if (event.source === inner.contentWindow && event.origin === 'null') {
      window.parent.postMessage(event.data, '*');
    }
  });
  notifyReady();
})();</script>
</body></html>`;

export function resolveMcpAppSandboxCsp(requested: string | null | undefined): string {
  return requested && requested.length <= 4_096 && !/[\r\n]/.test(requested)
    ? requested
    : MCP_APP_SANDBOX_DEFAULT_CSP;
}

export function createMcpAppSandboxResponse(requestUrl: string): Response {
  const url = new URL(requestUrl);
  const csp = resolveMcpAppSandboxCsp(url.searchParams.get('csp'));
  return new Response(MCP_APP_SANDBOX_HTML, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': csp,
      'Cache-Control': 'no-store',
    },
  });
}

const KIND_PRIORITY: Array<{ namespace: string; kind: McpAppEntrypointKind }> = [
  { namespace: 'pulse/ui', kind: 'node' },
  { namespace: 'openai/ui', kind: 'global' },
  { namespace: 'openai/ui', kind: 'thread' },
];

const MIN_NODE_SIZE = 200;
const MAX_NODE_SIZE = 2_000;

function pickEntrypoint(entrypoints: McpAppEntrypointLike[] = [], only?: McpAppEntrypointKind) {
  for (const candidate of KIND_PRIORITY) {
    if (only && candidate.kind !== only) continue;
    const match = entrypoints.find(
      (entry) => entry.namespace === candidate.namespace && entry.type === candidate.kind,
    );
    if (match) return { kind: candidate.kind, entry: match };
  }
  return undefined;
}

function optionalString(value: unknown, maxLength: number): string | undefined {
  return typeof value === 'string' && value.trim() && value.length <= maxLength
    ? value.trim()
    : undefined;
}

function nodeSize(value: unknown): McpAppEntrypointListing['defaultSize'] {
  if (!Array.isArray(value) || value.length !== 2) return undefined;
  const [width, height] = value;
  if (typeof width !== 'number' || typeof height !== 'number') return undefined;
  if (!Number.isFinite(width) || !Number.isFinite(height)) return undefined;
  const clamp = (size: number) => Math.round(Math.min(MAX_NODE_SIZE, Math.max(MIN_NODE_SIZE, size)));
  return { width: clamp(width), height: clamp(height) };
}

/** Resolve one openable entrypoint per MCP App tool, preferring Pulse `node`. */
export function toMcpAppEntrypointListing(
  app: McpAppToolDescriptorLike,
  only?: McpAppEntrypointKind,
): McpAppEntrypointListing | undefined {
  const picked = pickEntrypoint(app.entrypoints, only);
  if (!picked) return undefined;
  const { options } = picked.entry;
  const nodeType = picked.kind === 'node' ? optionalString(options.nodeType, 128) : undefined;
  const defaultSize = picked.kind === 'node' ? nodeSize(options.defaultSize) : undefined;
  return {
    serverName: app.serverName,
    toolName: app.toolName,
    resourceUri: app.resourceUri,
    title:
      (picked.kind === 'node' ? optionalString(options.title, 120) : undefined) ??
      app.title ??
      app.toolName,
    kind: picked.kind,
    ...(nodeType ? { nodeType } : {}),
    ...(defaultSize ? { defaultSize } : {}),
  };
}

/**
 * Entrypoints of one kind, e.g. every OpenAI `global` app for the Sidebar,
 * even when the same tool also declares a higher-priority Pulse `node`.
 */
export function listMcpAppEntrypointsOfKind(
  apps: McpAppToolDescriptorLike[],
  kind: McpAppEntrypointKind,
): McpAppEntrypointListing[] {
  return apps
    .map((app) => toMcpAppEntrypointListing(app, kind))
    .filter((listing): listing is McpAppEntrypointListing => Boolean(listing));
}

export function listMcpAppEntrypoints(apps: McpAppToolDescriptorLike[]): McpAppEntrypointListing[] {
  const listings = apps
    .map((app) => toMcpAppEntrypointListing(app))
    .filter((listing): listing is McpAppEntrypointListing => Boolean(listing));
  const globalApps = new Set(
    listings
      .filter((listing) => listing.kind === 'global')
      .map((listing) => `${listing.serverName}\n${listing.resourceUri}`),
  );
  return listings.filter(
    (listing) =>
      listing.kind !== 'thread' || !globalApps.has(`${listing.serverName}\n${listing.resourceUri}`),
  );
}
