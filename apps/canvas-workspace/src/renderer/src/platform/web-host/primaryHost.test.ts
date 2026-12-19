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
    expect(html).toContain('data-drawer-switch-host');
    expect(html).toContain('primary.example.com');

    clearPrimaryHost();
    expect(readPrimaryHost()).toBeNull();
  });

  it('persists multiple owned hosts, promotes next host on removal, and renders multi-device count', async () => {
    const { readOwnedHosts, removeOwnedHost, upsertOwnedHost } = await import('./primaryHost');
    savePrimaryHost({ endpoint: 'https://mac-a.ts.net:4771', token: 'tok-a', label: 'Office Mac' });
    upsertOwnedHost({ endpoint: 'https://mac-b.ts.net:4771', token: 'tok-b', label: 'Home Studio' });

    expect(readOwnedHosts().map((h) => h.endpoint)).toEqual([
      'https://mac-b.ts.net:4771',
      'https://mac-a.ts.net:4771',
    ]);

    const html = renderPrimaryHostDrawerHtml({
      endpoint: 'https://mac-a.ts.net:4771',
      token: 'tok-a',
      role: 'admin',
    });
    expect(html).toContain('主主机 · Office Mac');
    expect(html).toContain('管理');
    expect(html).toContain('data-drawer-switch-host');

    removeOwnedHost('https://mac-a.ts.net:4771');
    expect(readOwnedHosts().map((h) => h.endpoint)).toEqual(['https://mac-b.ts.net:4771']);
    expect(readPrimaryHost()?.endpoint).toBe('https://mac-b.ts.net:4771');
  });

  it('gates in-app camera QR scanner on secure context and native BarcodeDetector', async () => {
    const { canUseInAppQrScanner } = await import('./mobile/qrScanner');
    expect(canUseInAppQrScanner()).toBe(false);
  });

  it('keeps device and folder context for same-name Agent workspace search results', async () => {
    const { openMobileDrawer } = await import('./mobileDrawer');
    const root = document.documentElement;
    const previous = root.dataset.pulseH5Tab;
    root.dataset.pulseH5Tab = 'chat';
    const close = openMobileDrawer({
      query: '', scopes: [], usesGlobalChat: true, peerCount: 1, canCreateWorkspace: true,
      listSessions: async () => [], openSession: () => false,
      onSelectWorkspace: vi.fn(), onSelectGlobal: vi.fn(), onOpenMenu: vi.fn(),
      onCreateWorkspace: vi.fn(), onJoinShared: vi.fn(), onRemoveWorkspace: vi.fn(),
      currentEndpoint: 'https://a.test', activeWorkspaceId: 'a',
      folders: [{ id: 'f', name: 'Product' }],
      workspaces: [
        { id: 'a', name: 'Pulse', folderId: 'f' },
        { id: 'b', name: 'Pulse' },
        { id: 'c', name: 'Notes' },
      ],
      savedWorkspaces: [
        { workspaceId: 'b', endpoint: 'https://b.test' },
        { workspaceId: 'c', endpoint: 'https://c.test', shareLabel: 'Guest' },
      ],
      deviceLabels: new Map([['https://b.test', 'Studio']]),
    });
    try {
      const panel = document.querySelector<HTMLElement>('.pulse-h5-drawer')!;
      const picker = panel.querySelector<HTMLButtonElement>('[data-drawer-projects]')!;
      picker.click();
      const input = panel.querySelector<HTMLInputElement>('input')!;
      const search = (value: string) => {
        input.value = value;
        input.dispatchEvent(new Event('input'));
        return Array.from(panel.querySelectorAll('.pulse-h5-device-group:not([hidden])'),
          group => group.querySelector('.pulse-h5-drawer-label')?.textContent);
      };
      expect(search('pulse')).toEqual([expect.stringContaining('a.test'), 'Studio']);
      expect(panel.querySelector<HTMLElement>('.pulse-h5-folder-group')?.hidden).toBe(false);
      expect(search('product')).toEqual([expect.stringContaining('a.test')]);
      expect(search('studio')).toEqual(['Studio']);
      expect(search('missing')).toEqual([]);
      expect(panel.querySelector<HTMLElement>('[data-no-workspaces]')?.hidden).toBe(false);
      expect(search('')).toHaveLength(3);
      const edit = panel.querySelector<HTMLButtonElement>('[data-edit-workspaces]')!;
      edit.click();
      expect(edit.getAttribute('aria-pressed')).toBe('true');
      picker.click();
      expect(edit.hidden).toBe(true);
      expect(panel.querySelector('[data-editing]')).toBeNull();
    } finally {
      close();
      if (previous === undefined) delete root.dataset.pulseH5Tab;
      else root.dataset.pulseH5Tab = previous;
    }
  });

  it('groups imported device and shared workspaces separately from primary host workspaces', async () => {
    const { renderDrawerWorkspaceRows } = await import('./mobileCardsRender');
    const html = renderDrawerWorkspaceRows({
      workspaces: [
        { id: 'ws-ai', name: 'AI 实践化', folderId: 'f-ai' },
        { id: 'ws-mac', name: 'Pulse Canvas(MAC)' },
        { id: 'ws-shared', name: 'Q2 设计评审' },
      ],
      folders: [{ id: 'f-ai', name: 'AI' }],
      activeWorkspaceId: 'ws-ai',
      isGlobalActive: false,
      canRemove: true,
      currentEndpoint: 'https://vps.example.com',
      savedWorkspaces: [
        { workspaceId: 'ws-ai', endpoint: 'https://vps.example.com' },
        { workspaceId: 'ws-mac', endpoint: 'https://mac.tail.ts.net:4771' },
        { workspaceId: 'ws-shared', endpoint: 'https://peer.example.com', shareLabel: 'Alex' },
      ],
    });
    expect(html).toContain('AI');
    expect(html).toContain('来自 mac.tail.ts.net:4771');
    expect(html).toContain('共享给我');
    expect(html.indexOf('AI 实践化')).toBeLessThan(html.indexOf('来自 mac.tail.ts.net:4771'));
    expect(html.indexOf('来自 mac.tail.ts.net:4771')).toBeLessThan(html.indexOf('Pulse Canvas(MAC)'));
    expect(html.indexOf('共享给我')).toBeLessThan(html.indexOf('Q2 设计评审'));
  });
});
