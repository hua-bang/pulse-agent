import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CanvasNode } from '../../../../../shared/canvas';
import {
  buildArtifactSrcdoc,
  extractNodeArtifactId,
  renderArtifactPreviewHtml,
} from '../mobile/artifactPreview';
import { renderReaderHtml } from '../mobileCardsRender';
import { createWebArtifactsClient } from './webArtifactsClient';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createWebArtifactsClient', () => {
  it('routes CRUD requests to /v1/artifacts and dispatches SSE change events', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        artifact: {
          id: 'art-1',
          workspaceId: 'ws-1',
          type: 'html',
          title: 'Chart',
          versions: [{ id: 'v1', content: '<h1>Hi</h1>', createdAt: 1 }],
          currentVersionId: 'v1',
          createdAt: 1,
          updatedAt: 1,
        },
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const { artifacts, handleSseEvent } = createWebArtifactsClient(
      {
        endpoint: 'http://127.0.0.1:4770',
        token: 'tok',
        role: 'admin',
        senderName: 'Test',
        clientId: 'cli-1',
      },
      () => 'ws-1',
    );

    const res = await artifacts.get('ws-1', 'art-1');
    expect(res.ok).toBe(true);
    expect(res.artifact?.title).toBe('Chart');
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:4770/v1/artifacts/art-1?workspaceId=ws-1',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer tok' }),
      }),
    );

    const seen: unknown[] = [];
    const unsub = artifacts.onChange((ev) => seen.push(ev));
    expect(handleSseEvent({ domain: 'artifact', workspaceId: 'ws-1', artifactId: 'art-1', kind: 'update' })).toBe(true);
    expect(handleSseEvent({ domain: 'canvas', scopeId: 'ws-1' })).toBe(false);
    expect(seen).toEqual([{ workspaceId: 'ws-1', artifactId: 'art-1', kind: 'update' }]);
    unsub();
  });
});

describe('mobileArtifactPreview', () => {
  it('renders sandboxed srcdoc iframe for artifact-backed iframe nodes', () => {
    const node: CanvasNode = {
      id: 'node-art',
      type: 'iframe',
      title: 'Sales Dashboard',
      x: 0,
      y: 0,
      width: 400,
      height: 300,
      data: { url: '', artifactId: 'art-42' },
    };

    expect(extractNodeArtifactId(node)).toBe('art-42');

    const srcdoc = buildArtifactSrcdoc({
      id: 'art-42',
      workspaceId: 'ws-1',
      type: 'svg',
      title: 'Sales Dashboard',
      versions: [{ id: 'v1', content: '<svg><circle r="5"/></svg>', createdAt: 1 }],
      currentVersionId: 'v1',
      createdAt: 1,
      updatedAt: 1,
    });
    expect(srcdoc).toContain('<svg><circle r="5"/></svg>');

    const html = renderReaderHtml(node, 'ws-1', '', 1, { status: 'ready', srcdoc });
    expect(html).toContain('sandbox="allow-scripts allow-forms"');
    expect(html).toContain('srcdoc=');
    expect(html).not.toContain('allow-same-origin');

    const loadingHtml = renderArtifactPreviewHtml(node, { status: 'loading' });
    expect(loadingHtml).toContain('正在加载可视化产物');
  });
});
