import type { Artifact } from '../../../../../shared/api/artifacts';
import type { CanvasWorkspaceApi } from '../../../../../shared/api/workspace-api';
import type { CanvasNode } from '../../../../../shared/canvas';

interface MobileMcpAppBinding {
  serverName: string;
  resourceUri: string;
}

export interface MobileArtifactPreviewState {
  status: 'loading' | 'ready' | 'error';
  srcdoc?: string;
  error?: string;
}

function escapeAttr(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function extractNodeArtifactId(node: CanvasNode): string {
  if (node.type !== 'iframe') return '';
  const data = (node.data ?? {}) as Record<string, unknown>;
  return typeof data.artifactId === 'string' ? data.artifactId.trim() : '';
}

export function extractNodeMcpAppBinding(node: CanvasNode): MobileMcpAppBinding | undefined {
  if (node.type !== 'plugin') return undefined;
  const data = (node.data ?? {}) as Record<string, unknown>;
  if (data.nodeType !== 'mcp-app') return undefined;
  const payload = data.payload as Record<string, unknown> | undefined;
  if (!payload || typeof payload !== 'object') return undefined;
  const serverName = typeof payload.serverName === 'string' ? payload.serverName.trim() : '';
  const resourceUri = typeof payload.resourceUri === 'string' ? payload.resourceUri.trim() : '';
  if (!serverName || !resourceUri.startsWith('ui://')) return undefined;
  return { serverName, resourceUri };
}

export function buildArtifactSrcdoc(artifact: Artifact): string {
  const version =
    artifact.versions.find((v) => v.id === artifact.currentVersionId) ??
    artifact.versions[artifact.versions.length - 1];
  const raw = version?.content ?? '';
  if (artifact.type === 'svg') {
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;padding:12px;background:#fff;display:flex;align-items:center;justify-content:center;min-height:100vh;box-sizing:border-box}svg{max-width:100%;height:auto}</style></head><body>${raw}</body></html>`;
  }
  if (artifact.type === 'mermaid') {
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;padding:16px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;line-height:1.5;background:#f8fafc;color:#0f172a;white-space:pre-wrap}</style></head><body>${escapeAttr(raw)}</body></html>`;
  }
  return raw;
}

export function renderArtifactPreviewHtml(
  node: CanvasNode,
  state?: MobileArtifactPreviewState,
): string {
  if (!state || state.status === 'loading') {
    return '<p class="pulse-h5-empty">正在加载可视化产物…</p>';
  }
  if (state.status === 'error' || !state.srcdoc) {
    return `<p class="pulse-h5-empty">${escapeAttr(state.error || '产物内容加载失败')}</p>`;
  }
  const title = escapeAttr(node.title || 'Artifact 预览');
  return `<iframe class="pulse-h5-reader-iframe" title="${title}" sandbox="allow-scripts allow-forms" srcdoc="${escapeAttr(state.srcdoc)}"></iframe>`;
}

function extractResourceHtml(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const contents = (value as { contents?: unknown }).contents;
  const first = Array.isArray(contents) ? (contents[0] as { text?: unknown } | undefined) : undefined;
  return typeof first?.text === 'string' ? first.text : undefined;
}

export function createMobileArtifactCache(api: CanvasWorkspaceApi): {
  getState: (workspaceId: string, key: string) => MobileArtifactPreviewState | undefined;
  ensureLoaded: (workspaceId: string, artifactId: string, onUpdate: () => void) => void;
  ensureMcpAppLoaded: (workspaceId: string, binding: MobileMcpAppBinding, onUpdate: () => void) => void;
  invalidate: (workspaceId: string, key: string) => void;
} {
  const cache = new Map<string, MobileArtifactPreviewState>();
  const keyOf = (wsId: string, id: string) => `${wsId}::${id}`;

  return {
    getState: (wsId, id) => cache.get(keyOf(wsId, id)),
    invalidate: (wsId, id) => {
      cache.delete(keyOf(wsId, id));
    },
    ensureLoaded: (wsId, id, onUpdate) => {
      const key = keyOf(wsId, id);
      const existing = cache.get(key);
      if (existing && (existing.status === 'loading' || existing.status === 'ready')) return;
      cache.set(key, { status: 'loading' });
      void api.artifacts
        .get(wsId, id)
        .then(async (res) => {
          if (res.ok && res.artifact) {
            let srcdoc = buildArtifactSrcdoc(res.artifact);
            if (res.artifact.type === 'mermaid') {
              const version =
                res.artifact.versions.find((v) => v.id === res.artifact?.currentVersionId)
                ?? res.artifact.versions[res.artifact.versions.length - 1];
              if (version?.content) {
                try {
                  const { renderMermaidSource } = await import('../../../utils/mermaid');
                  const rendered = await renderMermaidSource(version.content);
                  if (rendered.ok) {
                    srcdoc = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;padding:12px;background:#fff;display:flex;align-items:center;justify-content:center;min-height:100vh;box-sizing:border-box}svg{max-width:100%;height:auto}</style></head><body>${rendered.svg}</body></html>`;
                  }
                } catch {
                  // Keep source fallback srcdoc.
                }
              }
            }
            cache.set(key, { status: 'ready', srcdoc });
          } else {
            cache.set(key, { status: 'error', error: res.error || '未找到该产物' });
          }
          onUpdate();
        })
        .catch((err) => {
          cache.set(key, {
            status: 'error',
            error: err instanceof Error ? err.message : String(err),
          });
          onUpdate();
        });
    },
    ensureMcpAppLoaded: (wsId, binding, onUpdate) => {
      const id = `mcp-app:${binding.serverName}:${binding.resourceUri}`;
      const key = keyOf(wsId, id);
      const existing = cache.get(key);
      if (existing && (existing.status === 'loading' || existing.status === 'ready')) return;
      cache.set(key, { status: 'loading' });
      void api.agent.mcpApps
        .readResource({ kind: 'workspace', workspaceId: wsId }, binding.serverName, binding.resourceUri)
        .then((res) => {
          const html = res.ok ? extractResourceHtml(res.value) : undefined;
          if (html) {
            cache.set(key, { status: 'ready', srcdoc: html });
          } else {
            cache.set(key, { status: 'error', error: res.error || 'MCP App 资源加载失败' });
          }
          onUpdate();
        })
        .catch((err) => {
          cache.set(key, {
            status: 'error',
            error: err instanceof Error ? err.message : String(err),
          });
          onUpdate();
        });
    },
  };
}

export function resolveArtifactPreviewForNode(
  cache: ReturnType<typeof createMobileArtifactCache>,
  workspaceId: string,
  node: CanvasNode,
  onUpdate: () => void,
): MobileArtifactPreviewState | undefined {
  if (!workspaceId) return undefined;
  const artifactId = extractNodeArtifactId(node);
  if (artifactId) {
    const state = cache.getState(workspaceId, artifactId);
    if (!state) cache.ensureLoaded(workspaceId, artifactId, onUpdate);
    return cache.getState(workspaceId, artifactId);
  }
  const binding = extractNodeMcpAppBinding(node);
  if (binding) {
    const key = `mcp-app:${binding.serverName}:${binding.resourceUri}`;
    const state = cache.getState(workspaceId, key);
    if (!state) cache.ensureMcpAppLoaded(workspaceId, binding, onUpdate);
    return cache.getState(workspaceId, key);
  }
  return undefined;
}
