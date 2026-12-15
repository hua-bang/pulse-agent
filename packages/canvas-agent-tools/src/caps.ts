export const HOST_CAPABILITIES = [
  'storage',
  'files',
  'pty',
  'network',
  'desktop.browser',
  'desktop.dock',
  'desktop.screen',
  'desktop.plugin',
  'desktop.webview_control',
  'desktop.host_eval',
] as const;

export type HostCapability = (typeof HOST_CAPABILITIES)[number];

/** Capabilities always available on a Mac/Desktop Electron host. */
export const DESKTOP_HOST_PROVIDES: ReadonlySet<HostCapability> = new Set<HostCapability>(HOST_CAPABILITIES);

/** Capabilities always available on a pure-Node VPS/Web daemon (even when no Desktop client is online). */
export const CLOUD_HOST_BASE_PROVIDES: ReadonlySet<HostCapability> = new Set<HostCapability>([
  'storage',
  'files',
  'pty',
  'network',
]);

/** Capabilities that can be fulfilled remotely when a same-workspace Desktop client connects via CapabilityRelay. */
export const RELAYABLE_DESKTOP_CAPABILITIES: ReadonlySet<HostCapability> = new Set<HostCapability>([
  'desktop.browser',
  'desktop.dock',
  'desktop.screen',
  'desktop.plugin',
  'desktop.webview_control',
]);

const WEBVIEW_CONTROL_RELAY_NAMES = new Set([
  'browser.page.click',
  'browser.page.fill',
  'browser.page.press',
  'browser.page.scroll',
  'browser.page.wait_for',
  'browser.page.eval',
]);

export function capabilityForRelayName(capabilityName: string): HostCapability | null {
  if (capabilityName.startsWith('browser.tabs.') || capabilityName.startsWith('browser.history.') || capabilityName.startsWith('browser.plugin-pages.')) {
    return 'desktop.dock';
  }
  if (WEBVIEW_CONTROL_RELAY_NAMES.has(capabilityName) || capabilityName.startsWith('page.')) {
    return 'desktop.webview_control';
  }
  if (capabilityName.startsWith('browser.page.')) return 'desktop.browser';
  if (capabilityName.startsWith('screen.')) return 'desktop.screen';
  if (capabilityName.startsWith('plugins.') || capabilityName.startsWith('canvas.plugin-nodes.')) return 'desktop.plugin';
  if (capabilityName.startsWith('host.renderer.')) return 'desktop.host_eval';
  return null;
}

export function resolveEffectiveProvides(
  baseProvides: ReadonlySet<HostCapability>,
  relayedCapabilityNames: Iterable<string> = [],
): ReadonlySet<HostCapability> {
  const effective = new Set<HostCapability>(baseProvides);
  for (const name of relayedCapabilityNames) {
    const cap = capabilityForRelayName(name);
    if (cap && RELAYABLE_DESKTOP_CAPABILITIES.has(cap)) {
      effective.add(cap);
    }
  }
  return effective;
}

export function canHostProvide(
  requires: readonly HostCapability[],
  provides: ReadonlySet<HostCapability>,
): boolean {
  return requires.every((cap) => provides.has(cap));
}
