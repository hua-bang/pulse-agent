// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearPrimaryHost,
  deleteMountFromPrimaryHost,
  pushMountToPrimaryHost,
  readPrimaryHost,
  renderPrimaryHostDrawerHtml,
  savePrimaryHost,
  syncPrimaryHostMounts,
} from './primaryHost';
import { readSavedWebWorkspaces, upsertSavedWebWorkspace } from './webWorkspaceList';

describe('primaryHost', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('supports independent guest mode without binding a primary host', () => {
    expect(readPrimaryHost()).toBeNull();
    const html = renderPrimaryHostDrawerHtml({
      endpoint: 'https://share.example.com',
      token: 'share-tok',
      role: 'editor',
      workspaceId: 'ws-shared-1',
    });
    expect(html).toContain('独立模式（未绑主机器）');
    expect(html).toContain('data-drawer-bind-primary');
  });

  it('merges cloud mounts and promotes local guest shares when syncing with primary host', async () => {
    upsertSavedWebWorkspace({
      workspaceId: 'ws-local-share',
      endpoint: 'http://192.168.1.20:4770',
      token: 'lan-tok',
      workspaceName: 'Mac LAN',
    });
    savePrimaryHost({
      endpoint: 'https://primary.example.com/',
      token: 'admin-tok',
    });

    const calls: Array<{ url: string; method: string; body?: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        calls.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined });
        if (method === 'GET' && url.endsWith('/v1/web-mounts')) {
          return new Response(
            JSON.stringify({
              ok: true,
              mounts: [
                {
                  workspaceId: 'ws-cloud-share',
                  endpoint: 'https://other-vps.example.com',
                  token: 'cloud-share-tok',
                  workspaceName: 'VPS-2 Shared',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ ok: true, mounts: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );

    const merged = await syncPrimaryHostMounts();
    expect(merged.map((w) => w.workspaceId).sort()).toEqual(['ws-cloud-share', 'ws-local-share']);
    expect(readSavedWebWorkspaces()).toHaveLength(2);
    expect(calls.some((c) => c.method === 'PUT' && c.url === 'https://primary.example.com/v1/web-mounts')).toBe(true);
  });

  it('pushes external share mounts and deletes without overwriting primary host', () => {
    savePrimaryHost({ endpoint: 'https://primary.example.com', token: 'admin-tok' });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    pushMountToPrimaryHost({
      workspaceId: 'ws-ext',
      endpoint: 'https://ext.example.com',
      token: 'ext-share-tok',
    });
    deleteMountFromPrimaryHost('ws-ext');

    expect(fetchMock).toHaveBeenCalledWith(
      'https://primary.example.com/v1/web-mounts',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      'https://primary.example.com/v1/web-mounts/ws-ext',
      expect.objectContaining({ method: 'DELETE' }),
    );

    const html = renderPrimaryHostDrawerHtml({
      endpoint: 'https://ext.example.com',
      token: 'ext-share-tok',
      role: 'editor',
      workspaceId: 'ws-ext',
    });
    expect(html).toContain('data-drawer-return-primary');
    expect(html).toContain('primary.example.com');

    clearPrimaryHost();
    expect(readPrimaryHost()).toBeNull();
  });
});
