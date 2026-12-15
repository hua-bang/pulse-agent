import { describe, expect, it } from 'vitest';
import {
  CLOUD_HOST_BASE_PROVIDES,
  DESKTOP_HOST_PROVIDES,
  HOST_CAPABILITIES,
  resolveEffectiveProvides,
} from '../caps.js';
import { unavailableCapabilityPort } from '../ports.js';
import {
  SHARED_TOOL_CATALOG,
  deriveHostToolAvailability,
  resolveCanonicalToolName,
} from './catalog.js';
import {
  DESKTOP_CAPABILITY_CATALOG_ENTRIES,
  createDesktopCapabilityTools,
} from './desktop-capability-tools.js';

describe('shared agent tool catalog parity (derived from requires + provides, zero allowlist)', () => {
  it('contains unique canonical names, unique aliases, and only valid HostCapabilities', () => {
    const validCaps = new Set<string>(HOST_CAPABILITIES);
    const seenNames = new Set<string>();
    const seenAliases = new Set<string>();

    for (const entry of SHARED_TOOL_CATALOG) {
      expect(seenNames.has(entry.name), `Duplicate canonical tool name: ${entry.name}`).toBe(false);
      seenNames.add(entry.name);
      for (const cap of entry.requires) {
        expect(validCaps.has(cap), `Unknown capability "${cap}" on tool "${entry.name}"`).toBe(true);
      }
      for (const alias of entry.aliases ?? []) {
        expect(seenNames.has(alias), `Alias "${alias}" collides with canonical name`).toBe(false);
        expect(seenAliases.has(alias), `Duplicate alias "${alias}"`).toBe(false);
        seenAliases.add(alias);
      }
    }

    // Locked naming decisions: clarify canonical (user_ask alias), canvas_get_overview (canvas_read_context alias).
    expect(resolveCanonicalToolName('user_ask')).toBe('clarify');
    expect(resolveCanonicalToolName('canvas_read_context')).toBe('canvas_get_overview');
    expect(resolveCanonicalToolName('workspace_list')).toBe('canvas_list_workspaces');
    expect(resolveCanonicalToolName('scheduled_task_list')).toBe('scheduled_list_tasks');
  });

  it('derives Desktop vs Cloud vs Cloud+RelayedMac availability purely from requires + provides', () => {
    const desktop = deriveHostToolAvailability(DESKTOP_HOST_PROVIDES);
    expect(desktop.unavailable).toEqual([]);
    expect(desktop.available).toHaveLength(SHARED_TOOL_CATALOG.length);

    const cloudOffline = deriveHostToolAvailability(CLOUD_HOST_BASE_PROVIDES);
    const expectedDesktopOnly = SHARED_TOOL_CATALOG.filter((e) =>
      e.requires.some((cap) => cap.startsWith('desktop.')),
    ).map((e) => e.name);
    expect(cloudOffline.unavailable).toEqual(expectedDesktopOnly);
    expect(DESKTOP_CAPABILITY_CATALOG_ENTRIES.every((e) => Boolean(e.capabilityName))).toBe(true);
    expect(cloudOffline.available).toContain('bash');
    expect(cloudOffline.available).toContain('canvas_create_node');
    expect(cloudOffline.available).toContain('clarify');
    expect(cloudOffline.available).toContain('dock_execute_terminal');

    // When a same-workspace Mac connects via CapabilityRelay providing browser.page.read,
    // desktop.browser tools immediately become available on Cloud without changing the catalog.
    const cloudWithMacBrowser = deriveHostToolAvailability(
      resolveEffectiveProvides(CLOUD_HOST_BASE_PROVIDES, ['browser.page.read', 'browser.tabs.list']),
    );
    expect(cloudWithMacBrowser.available).toContain('browser_read_page');
    expect(cloudWithMacBrowser.available).toContain('dock_list_tabs');
    expect(cloudWithMacBrowser.unavailable).toContain('screen_capture');
  });

  it('degrades desktop capability tools cleanly to capability_unavailable when Mac is offline and relays when online', async () => {
    const offlineTools = createDesktopCapabilityTools({
      workspaceId: 'ws-1',
      capabilityPort: unavailableCapabilityPort,
    });
    expect(Object.keys(offlineTools)).toContain('browser_read_page');
    expect(offlineTools.browser_read_page.defer_loading).toBe(true);

    const offlineRes = (await offlineTools.browser_read_page.execute({})) as {
      ok: boolean;
      code: string;
    };
    expect(offlineRes.ok).toBe(false);
    expect(offlineRes.code).toBe('capability_unavailable');

    const calls: Array<{ name: string; workspaceId: string }> = [];
    const relayedTools = createDesktopCapabilityTools({
      workspaceId: 'ws-1',
      capabilityPort: {
        call: async (name, _input, ctx) => {
          calls.push({ name, workspaceId: ctx.workspaceId });
          return { ok: true, value: { title: 'Pulse Docs', text: 'Relayed from Mac' } };
        },
      },
    });
    const relayedRes = (await relayedTools.browser_read_page.execute({})) as {
      ok: boolean;
      title: string;
      text: string;
    };
    expect(relayedRes).toEqual({ ok: true, title: 'Pulse Docs', text: 'Relayed from Mac' });
    expect(calls).toEqual([{ name: 'browser.page.read', workspaceId: 'ws-1' }]);
  });

  it.each([true, false])('relays fullPage=%s through the browser tool schema', async (fullPage) => {
    const input = { nodeId: 'link:fixture', strategy: 'screenshot', fullPage };
    const tool = createDesktopCapabilityTools({
      workspaceId: 'ws-1',
      capabilityPort: {
        call: async (name, payload) => {
          expect(name).toBe('browser.page.read');
          expect(payload).toEqual(input);
          return { ok: true, value: { imagePath: '/tmp/example.png' } };
        },
      },
    }).browser_read_page;
    await expect(tool.execute(tool.inputSchema.parse(input))).resolves.toMatchObject({
      ok: true, imagePath: '/tmp/example.png',
    });
  });

  it('rejects cross-workspace relay overrides when allowedWorkspaceId is set', async () => {
    const calls: Array<{ name: string; workspaceId: string }> = [];
    const scopedTools = createDesktopCapabilityTools({
      workspaceId: 'ws-a',
      allowedWorkspaceId: 'ws-a',
      capabilityPort: {
        call: async (name, _input, ctx) => {
          calls.push({ name, workspaceId: ctx.workspaceId });
          return { ok: true, value: { ok: true } };
        },
      },
    });

    const denied = (await scopedTools.browser_read_page.execute({ workspaceId: 'ws-b' })) as {
      ok: boolean;
      code: string;
    };
    expect(denied.ok).toBe(false);
    expect(denied.code).toBe('capability_forbidden');
    expect(calls).toEqual([]);

    const allowed = (await scopedTools.browser_read_page.execute({ workspaceId: 'ws-a' })) as { ok: boolean };
    expect(allowed.ok).toBe(true);
    expect(calls).toEqual([{ name: 'browser.page.read', workspaceId: 'ws-a' }]);
  });

  it('unlocks desktop.webview_control tools when browser page control capabilities are relayed', () => {
    const effective = resolveEffectiveProvides(CLOUD_HOST_BASE_PROVIDES, [
      'browser.tabs.open',
      'browser.page.click',
      'browser.page.press',
      'browser.page.scroll',
      'browser.page.wait_for',
    ]);
    const availability = deriveHostToolAvailability(effective);
    expect(availability.available).toContain('dock_open_tab');
    expect(availability.available).toContain('page_click');
    expect(availability.available).toContain('page_press');
    expect(availability.available).toContain('page_scroll');
    expect(availability.available).toContain('page_wait_for');

    const tools = createDesktopCapabilityTools({ workspaceId: 'ws-1' });
    expect(Object.keys(tools)).toEqual(expect.arrayContaining([
      'dock_open_tab',
      'page_click',
      'page_fill',
      'page_press',
      'page_scroll',
      'page_wait_for',
    ]));
  });
});
