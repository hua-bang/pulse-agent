import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureScreenshot, type AnyWebContents } from './reader';

const writeFile = vi.hoisted(() => vi.fn());
vi.mock('fs', () => ({ promises: { writeFile } }));
vi.mock('electron', () => ({ ipcMain: {} }));
vi.mock('./registry', () => ({}));

function guestFixture() {
  const capturePage = vi.fn().mockResolvedValue({
    isEmpty: () => false,
    toPNG: () => Buffer.from('viewport'),
  });
  const sendCommand = vi.fn(async (method: string) => {
    if (method === 'Page.getLayoutMetrics') {
      return {
        visualViewport: { clientWidth: 640, clientHeight: 480 },
        contentSize: { width: 640, height: 12000 },
      };
    }
    return { data: Buffer.from('cdp').toString('base64') };
  });
  const debug = { isAttached: () => false, attach: vi.fn(), detach: vi.fn(), sendCommand };
  const guest = { capturePage, debugger: debug } as unknown as AnyWebContents;
  return { guest, capturePage, debug };
}

describe('webview screenshots', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('saves the native viewport without attaching CDP or resizing', async () => {
    const { guest, capturePage, debug } = guestFixture();
    const result = await captureScreenshot(guest);
    expect(result.ok).toBe(true);
    expect(capturePage).toHaveBeenCalledWith();
    expect(debug.attach).not.toHaveBeenCalled();
    expect(writeFile).toHaveBeenCalledWith(result.imagePath, Buffer.from('viewport'));
  });

  it.each(['hidden', 'empty', 'rejected'])('uses viewport-only CDP for a %s native frame', async (reason) => {
    vi.useFakeTimers();
    const { guest, capturePage, debug } = guestFixture();
    if (reason === 'hidden') capturePage.mockReturnValueOnce(new Promise(() => {}));
    if (reason === 'empty') capturePage.mockResolvedValueOnce({ isEmpty: () => true });
    if (reason === 'rejected') capturePage.mockRejectedValueOnce(new Error('unavailable'));
    const pending = captureScreenshot(guest);
    await vi.advanceTimersByTimeAsync(2000);
    const result = await pending;
    expect(result.ok).toBe(true);
    expect(debug.sendCommand.mock.calls).toEqual([
      ['Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false }],
    ]);
    expect(writeFile).toHaveBeenCalledWith(result.imagePath, Buffer.from('cdp'));
  });

  it('releases emulation and the guest lock when CDP capture stalls', async () => {
    vi.useFakeTimers();
    const { guest, debug } = guestFixture();
    const send = debug.sendCommand.getMockImplementation()!;
    debug.sendCommand.mockImplementation((method) =>
      method === 'Page.captureScreenshot' ? new Promise(() => {}) : send(method),
    );
    const pending = captureScreenshot(guest, true);
    await vi.advanceTimersByTimeAsync(8000);
    await expect(pending).resolves.toMatchObject({ ok: false, error: 'Screenshot timed out' });
    expect(debug.sendCommand).toHaveBeenLastCalledWith('Emulation.clearDeviceMetricsOverride', undefined);
    expect(writeFile).not.toHaveBeenCalled();
    await expect(captureScreenshot(guest)).resolves.toMatchObject({ ok: true });
  });

  it('restores capped full-page emulation before a concurrent viewport capture', async () => {
    const { guest, capturePage, debug } = guestFixture();
    const results = await Promise.all([captureScreenshot(guest, true), captureScreenshot(guest)]);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(debug.sendCommand).toHaveBeenCalledWith('Emulation.setDeviceMetricsOverride',
      expect.objectContaining({ width: 1280, height: 8000 }));
    expect(debug.sendCommand).toHaveBeenLastCalledWith('Emulation.clearDeviceMetricsOverride', undefined);
    expect(debug.detach.mock.invocationCallOrder[0]).toBeLessThan(capturePage.mock.invocationCallOrder[0]);
    expect(capturePage).toHaveBeenCalledTimes(1);
  });
});
