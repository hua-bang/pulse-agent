import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  runtimeCall: vi.fn(),
  getWebContentsForNode: vi.fn(),
  findDockLinkTab: vi.fn(),
  ensureOperable: vi.fn(),
  activateWorkspaceWindow: vi.fn(),
  readDOMElement: vi.fn(),
}));

vi.mock('../../../webview/registry', () => ({
  getWebContentsForNode: mocks.getWebContentsForNode,
}));
vi.mock('../../../dock/tab-actions', () => ({
  findDockLinkTab: mocks.findDockLinkTab,
}));
vi.mock('../../../webview/ensure-operable', () => ({
  ensureOperable: mocks.ensureOperable,
}));
vi.mock('../../window-port', () => ({
  getCanvasWindowPort: () => ({
    activateWorkspaceWindow: mocks.activateWorkspaceWindow,
    getFocusedCanvasWindow: () => null,
    getLiveCanvasWindow: () => null,
  }),
}));
vi.mock('../../../webview/reader', () => ({
  readDOMElement: mocks.readDOMElement,
}));

vi.mock('../../../../shared/page-readiness', () => ({ PAGE_READINESS_HINT: 'readiness hint' }));
vi.mock('../../capability-port', () => ({
  getAgentCapabilityPort: () => ({ call: mocks.runtimeCall }),
}));
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));

import { createWebpageTools } from './webpage';

describe('browser_read_page capability adapter', () => {
  beforeEach(() => {
    mocks.runtimeCall.mockReset();
    mocks.getWebContentsForNode.mockReset();
    mocks.findDockLinkTab.mockReset();
    mocks.ensureOperable.mockReset();
    mocks.activateWorkspaceWindow.mockReset();
    mocks.readDOMElement.mockReset();
  });

  it('forwards explicit full-page screenshots through the tool schema', async () => {
    const tool = createWebpageTools('ws-1').browser_read_page;
    const input = { nodeId: 'web-1', strategy: 'screenshot', fullPage: true };
    mocks.runtimeCall.mockResolvedValue({ ok: true, value: { imagePath: '/tmp/example.png' } });
    await tool.execute(tool.inputSchema.parse(input));
    expect(mocks.runtimeCall).toHaveBeenCalledWith('browser.page.read', input, expect.anything());
  });

  it('preserves the legacy success payload', async () => {
    mocks.runtimeCall.mockResolvedValue({
      ok: true,
      value: {
        strategy: 'dom',
        title: 'Fixture',
        url: 'https://example.test/',
        text: 'hello',
        textLength: 5,
        hint: 'readiness hint',
      },
    });

    const output = JSON.parse(await createWebpageTools('ws-1').browser_read_page.execute({
      nodeId: 'web-1',
      strategy: 'dom',
    }));
    expect(output).toEqual({
      ok: true,
      strategy: 'dom',
      title: 'Fixture',
      url: 'https://example.test/',
      text: 'hello',
      textLength: 5,
      hint: 'readiness hint',
    });
    expect(mocks.runtimeCall).toHaveBeenCalledWith(
      'browser.page.read',
      { nodeId: 'web-1', strategy: 'dom' },
      expect.objectContaining({ workspaceId: 'ws-1' }),
    );
  });

  it('uses the legacy workspace override without leaking it into capability input', async () => {
    mocks.runtimeCall.mockResolvedValue({ ok: true, value: { strategy: 'dom', text: '' } });

    await createWebpageTools('ws-1').browser_read_page.execute({
      nodeId: 'web-1',
      workspaceId: 'ws-2',
      strategy: 'dom',
    });

    expect(mocks.runtimeCall).toHaveBeenCalledWith(
      'browser.page.read',
      { nodeId: 'web-1', strategy: 'dom' },
      expect.objectContaining({ workspaceId: 'ws-2' }),
    );
  });

  it('preserves strategy on read failures', async () => {
    mocks.runtimeCall.mockResolvedValue({
      ok: false,
      error: {
        code: 'page_read_failed',
        message: 'DOM extraction timed out',
        details: { strategy: 'dom' },
      },
    });

    const output = JSON.parse(await createWebpageTools('ws-1').browser_read_page.execute({
      nodeId: 'web-1',
      strategy: 'dom',
    }));
    expect(output).toEqual({
      ok: false,
      strategy: 'dom',
      error: 'DOM extraction timed out',
    });
  });
});

describe('plugin page reads', () => {
  beforeEach(() => {
    mocks.runtimeCall.mockReset();
    mocks.ensureOperable.mockReset();
  });

  it('reads a plugin page selection without a chat workspace', async () => {
    mocks.runtimeCall.mockResolvedValue({ ok: true, value: { text: 'quote', hasSelection: true } });

    const output = JSON.parse(await createWebpageTools('').browser_read_selection.execute({
      nodeId: 'plugin:weread/main',
    }));

    expect(output).toEqual({ ok: true, text: 'quote', hasSelection: true });
    expect(mocks.runtimeCall).toHaveBeenCalledWith(
      'browser.page.selection',
      { nodeId: 'plugin:weread/main' },
      expect.objectContaining({ workspaceId: '__plugin-pages__', actor: { kind: 'canvas-agent' } }),
    );
  });

  it('reads a plugin page DOM selection without activating a workspace', async () => {
    const pluginWc = { id: 9 };
    mocks.findDockLinkTab.mockReturnValue(undefined);
    mocks.getWebContentsForNode.mockImplementation((workspaceId: string) => (
      workspaceId === '__plugin-pages__' ? pluginWc : null
    ));
    mocks.readDOMElement.mockResolvedValue({ ok: false, selector: 'p', error: 'not found' });

    await createWebpageTools('ws-1').browser_read_dom_selection.execute({
      nodeId: 'plugin:weread/main',
      selector: 'p',
    });

    expect(mocks.readDOMElement).toHaveBeenCalledWith(pluginWc, 'p', 12_000);
    expect(mocks.ensureOperable).not.toHaveBeenCalled();
  });
});

describe('browser_read_dom_selection', () => {
  it('does not activate a workspace when a dock tab guest is temporarily unavailable', async () => {
    // The tab can be stale in the current published tab list while its
    // selection context is still being processed.
    mocks.findDockLinkTab.mockReturnValue(undefined);
    mocks.getWebContentsForNode.mockReturnValue(null);
    mocks.ensureOperable.mockImplementation(async (options: { activate: () => Promise<unknown> }) => {
      await options.activate();
      return null;
    });

    const output = JSON.parse(await createWebpageTools('ws-1').browser_read_dom_selection.execute({
      nodeId: 'link:youtube',
      selector: '#video',
    }));

    expect(output.ok).toBe(false);
    expect(mocks.activateWorkspaceWindow).not.toHaveBeenCalled();
    expect(mocks.ensureOperable).not.toHaveBeenCalled();
  });
});
