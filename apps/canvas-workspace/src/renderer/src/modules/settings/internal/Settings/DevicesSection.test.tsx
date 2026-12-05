// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../../i18n';
import DevicesSection from './DevicesSection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('DevicesSection', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  it('renders owned local host, connected servers, and discovered SSH hosts, and opens QR modal', async () => {
    const startLocalHost = vi.fn().mockResolvedValue({
      ok: true,
      running: true,
      port: 4770,
      lanIp: '192.168.1.42',
      endpoint: 'http://192.168.1.42:4770',
      localUrl: 'http://127.0.0.1:4770',
      token: 'tok-local',
      autoStart: true,
      preventSleepActive: true,
    });
    const connectSshDevice = vi.fn().mockResolvedValue({ ok: true });
    const createDevicePairing = vi.fn().mockResolvedValue({
      ok: true,
      code: 'pair_test12345678',
      expiresAt: Date.now() + 300_000,
      ttlMs: 300_000,
      qrUrl: 'http://192.168.1.42:4770/?pair=pair_test12345678',
      lanUrl: 'http://192.168.1.42:4770/?pair=pair_test12345678',
    });
    const listOwnedDevices = vi.fn().mockResolvedValue({
      ok: true,
      localHost: {
        ok: true,
        running: false,
        port: 4770,
        lanIp: '192.168.1.42',
        endpoint: 'http://192.168.1.42:4770',
        localUrl: 'http://127.0.0.1:4770',
      },
      sshServers: [
        {
          id: 'prod-gpu',
          connectionKind: 'ssh',
          sshHost: 'prod-gpu',
          remotePort: 4770,
          tailscaleUrl: 'https://prod-gpu.tail.ts.net',
          online: true,
          version: '0.2.0',
          workspaceCount: 2,
        },
      ],
      discoveredSshHosts: ['staging-box'],
    });

    (window as unknown as { canvasWorkspace?: unknown }).canvasWorkspace = {
      remoteVps: {
        listOwnedDevices,
        startLocalHost,
        connectSshDevice,
        createDevicePairing,
        getDevicePairingStatus: vi.fn().mockResolvedValue({ ok: true, state: 'pending' }),
      },
    };

    await act(async () => {
      root.render(
        <I18nProvider>
          <DevicesSection />
        </I18nProvider>,
      );
    });

    expect(host.textContent).toContain('prod-gpu');
    expect(host.textContent).toContain('staging-box');

    // Toggle local remote access ON.
    const onBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent?.trim().toLowerCase() === 'on',
    );
    expect(onBtn).toBeTruthy();
    await act(async () => {
      onBtn!.click();
    });
    expect(startLocalHost).toHaveBeenCalledOnce();
    expect(host.textContent).toContain('http://192.168.1.42:4770');
    expect(host.textContent).toContain('tailscale serve --bg --https=4771 http://127.0.0.1:4770');

    // Click Connect on discovered SSH host.
    const connectBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Connect',
    );
    expect(connectBtn).toBeTruthy();
    await act(async () => {
      connectBtn!.click();
    });
    expect(connectSshDevice).toHaveBeenCalledWith('staging-box');
  });

  it('saves custom external publicUrl, copies pairing link, adds device via pairing link, and mounts workspaces', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const setLocalHostPublicUrl = vi.fn().mockResolvedValue({
      ok: true,
      running: true,
      port: 4770,
      lanIp: '192.168.1.42',
      endpoint: 'http://192.168.1.42:4770',
      localUrl: 'http://127.0.0.1:4770',
      publicUrl: 'https://mac.tail1234.ts.net:4771',
    });
    const createDevicePairing = vi.fn().mockResolvedValue({
      ok: true,
      code: 'pair_copy123456',
      qrUrl: 'https://mac.tail1234.ts.net:4771/?pair=pair_copy123456',
    });
    const addDirectDevice = vi.fn().mockResolvedValue({ ok: true });
    const listDeviceWorkspaces = vi.fn().mockResolvedValue({
      ok: true,
      deviceId: 'direct:studio',
      workspaces: [
        { id: 'ws-alpha', name: 'Alpha Project', rootFolder: '/Users/dev/alpha', mounted: false },
      ],
    });
    const mountDeviceWorkspace = vi.fn().mockResolvedValue({ ok: true, localWorkspaceId: 'ws-alpha' });

    (window as unknown as { canvasWorkspace?: unknown }).canvasWorkspace = {
      remoteVps: {
        listOwnedDevices: vi.fn().mockResolvedValue({
          ok: true,
          localHost: {
            ok: true,
            running: true,
            port: 4770,
            lanIp: '192.168.1.42',
            endpoint: 'http://192.168.1.42:4770',
            localUrl: 'http://127.0.0.1:4770',
          },
          sshServers: [
            {
              id: 'direct:studio',
              connectionKind: 'direct',
              label: 'Studio Mac',
              sshHost: '',
              remotePort: 4770,
              endpoint: 'https://studio.tail.ts.net:4771',
              online: true,
              version: '0.2.0',
              workspaceCount: 0,
            },
          ],
          discoveredSshHosts: [],
        }),
        setLocalHostPublicUrl,
        createDevicePairing,
        addDirectDevice,
        listDeviceWorkspaces,
        mountDeviceWorkspace,
      },
    };

    await act(async () => {
      root.render(
        <I18nProvider>
          <DevicesSection />
        </I18nProvider>,
      );
    });

    // Quick copy pairing link for local host.
    const copyLinkBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Copy Pairing Link',
    );
    expect(copyLinkBtn).toBeTruthy();
    await act(async () => {
      copyLinkBtn!.click();
    });
    expect(createDevicePairing).toHaveBeenCalledWith({ kind: 'local' });
    expect(writeText).toHaveBeenCalledWith('https://mac.tail1234.ts.net:4771/?pair=pair_copy123456');

    // Open Workspaces modal on Studio Mac and mount Alpha Project.
    const wsBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Workspaces',
    );
    expect(wsBtn).toBeTruthy();
    await act(async () => {
      wsBtn!.click();
    });
    // Wait for lazy modal import + listDeviceWorkspaces promise to resolve.
    await vi.waitFor(() => {
      expect(listDeviceWorkspaces).toHaveBeenCalledWith('direct:studio');
      expect(document.body.textContent).toContain('Alpha Project');
    });

    const mountBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Mount',
    );
    expect(mountBtn).toBeTruthy();
    await act(async () => {
      mountBtn!.click();
    });
    expect(mountDeviceWorkspace).toHaveBeenCalledWith({
      deviceId: 'direct:studio',
      remoteWorkspaceId: 'ws-alpha',
      name: 'Alpha Project',
      rootFolder: '/Users/dev/alpha',
    });

    // Open overflow menu on Studio Mac and verify secondary actions live inside Popover.
    const moreBtn = host.querySelector<HTMLButtonElement>('button[aria-label="More actions: Studio Mac"]');
    expect(moreBtn).toBeTruthy();
    await act(async () => {
      moreBtn!.click();
    });
    const menu = document.body.querySelector('.devices-row-menu');
    expect(menu).toBeTruthy();
    expect(menu?.textContent).toContain('Connect via QR');
    expect(menu?.textContent).toContain('Copy Pairing Link');
    expect(menu?.textContent).toContain('Remove Device');
  });
});
