import { describe, expect, it, vi } from 'vitest';
import {
  chooseTailscaleHttpsPort,
  disableTailscaleHttps,
  enableTailscaleHttps,
  extractTailscaleActivationUrl,
  getTailscaleHostStatus,
  parseTailscaleServeStatus,
  resolveTailscaleBinary,
  type TailscaleExecResult,
} from './tailscale';

const RUNNING_STATUS_JSON = JSON.stringify({
  BackendState: 'Running',
  Self: {
    DNSName: 'jaspers-mac.tail1234.ts.net.',
    TailscaleIPs: ['100.64.12.34', 'fd7a:115c:a1e0::1'],
    Online: true,
  },
});

describe('tailscale local host helper', () => {
  it('prefers macOS app bundle binary when installed on darwin', () => {
    const bin = resolveTailscaleBinary({
      platform: 'darwin',
      fileExists: (p) => p === '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
    });
    expect(bin).toBe('/Applications/Tailscale.app/Contents/MacOS/Tailscale');
  });

  it('parses serve status JSON and identifies existing Pulse proxy ports', () => {
    const entries = parseTailscaleServeStatus(
      JSON.stringify({
        TCP: { '443': { HTTPS: true }, '4771': { HTTPS: true } },
        Web: {
          'jaspers-mac.tail1234.ts.net:443': {
            Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } },
          },
          'jaspers-mac.tail1234.ts.net:4771': {
            Handlers: { '/': { Proxy: 'http://127.0.0.1:4770' } },
          },
        },
      }),
      4770,
    );
    expect(entries.get(443)?.pointsToLocalPort).toBe(false);
    expect(entries.get(4771)?.pointsToLocalPort).toBe(true);
  });

  it('chooses localPort+1 (4771) and auto-steps on Serve or OS port conflicts', async () => {
    const occupied = parseTailscaleServeStatus(
      JSON.stringify({
        TCP: { '4771': { HTTPS: true } },
        Web: {
          'jaspers-mac.tail1234.ts.net:4771': {
            Handlers: { '/': { Proxy: 'http://127.0.0.1:8080' } },
          },
        },
      }),
      4770,
    );
    // 4771 occupied by another Serve rule, 4772 occupied by OS process -> selects 4773.
    const port = await chooseTailscaleHttpsPort({
      localPort: 4770,
      serveEntries: occupied,
      isPortAvailable: async (p) => p !== 4772,
    });
    expect(port).toBe(4773);
  });

  it('auto-enables Tailscale Serve HTTPS on 4771 and never touches 443', async () => {
    const calls: string[][] = [];
    const exec = vi.fn(async (_bin: string, args: string[]): Promise<TailscaleExecResult> => {
      calls.push(args);
      if (args[0] === 'status') return { ok: true, stdout: RUNNING_STATUS_JSON, stderr: '' };
      if (args[0] === 'serve' && args[1] === 'status') return { ok: true, stdout: '{}', stderr: '' };
      if (args[0] === 'serve' && args[1] === '--bg') return { ok: true, stdout: 'Available within your tailnet', stderr: '' };
      return { ok: false, stdout: '', stderr: 'unexpected' };
    });

    const result = await enableTailscaleHttps(4770, undefined, {
      exec,
      isPortAvailable: async () => true,
      platform: 'linux',
    });
    expect(result).toEqual({
      state: 'serving',
      dnsName: 'jaspers-mac.tail1234.ts.net',
      tailscaleIp: '100.64.12.34',
      httpsPort: 4771,
      httpsUrl: 'https://jaspers-mac.tail1234.ts.net:4771',
      directIpUrl: 'http://100.64.12.34:4770',
    });
    expect(calls).toContainEqual(['serve', '--bg', '--https=4771', 'http://127.0.0.1:4770']);
  });

  it('extracts Tailnet Serve activation URL when Serve is not yet enabled on the tailnet', async () => {
    const exec = vi.fn(async (_bin: string, args: string[]): Promise<TailscaleExecResult> => {
      if (args[0] === 'status') return { ok: true, stdout: RUNNING_STATUS_JSON, stderr: '' };
      if (args[0] === 'serve' && args[1] === 'status') return { ok: true, stdout: '{}', stderr: '' };
      return {
        ok: false,
        stdout: '',
        stderr: 'Serve is not enabled on your tailnet.\nTo enable, visit:\nhttps://login.tailscale.com/f/serve?node=abc123',
      };
    });

    const result = await enableTailscaleHttps(4770, undefined, {
      exec,
      isPortAvailable: async () => true,
      platform: 'linux',
    });
    expect(result.state).toBe('needs_serve_activation');
    expect(result.activationUrl).toBe('https://login.tailscale.com/f/serve?node=abc123');
    expect(result.directIpUrl).toBe('http://100.64.12.34:4770');
  });

  it('reports not_installed cleanly when tailscale CLI is missing', async () => {
    const status = await getTailscaleHostStatus(4770, undefined, {
      exec: async () => ({ ok: false, stdout: '', stderr: 'spawn tailscale ENOENT', code: 'ENOENT' }),
      platform: 'linux',
    });
    expect(status).toEqual({ state: 'not_installed' });
  });

  it('only disables dedicated non-reserved HTTPS ports', async () => {
    const exec = vi.fn(async () => ({ ok: true, stdout: '', stderr: '' }));
    expect(await disableTailscaleHttps(443, { exec, platform: 'linux' })).toBe(false);
    expect(exec).not.toHaveBeenCalled();
    expect(await disableTailscaleHttps(4771, { exec, platform: 'linux' })).toBe(true);
    expect(exec).toHaveBeenCalledWith('tailscale', ['serve', '--https=4771', 'off'], 5_000);
    expect(extractTailscaleActivationUrl('visit https://login.tailscale.com/f/serve?node=n1 now')).toBe(
      'https://login.tailscale.com/f/serve?node=n1',
    );
  });
});
