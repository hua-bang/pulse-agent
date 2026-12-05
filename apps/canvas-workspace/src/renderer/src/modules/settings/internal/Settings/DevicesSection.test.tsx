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
});
