import { CapabilityRuntime } from './runtime';
import { createTabCapabilities } from './tab-capabilities';
import { createNodeCapabilities } from './node-capabilities';
import { createPageCapabilities } from './page-capabilities';
import { createPluginCapabilities } from './plugin-capabilities';
import { createPluginPageCapabilities } from './plugin-page-capabilities';
import { getExperimentalFlagSync } from '../../settings/experimental-ipc';
import {
  EXPERIMENTAL_FLAG_AGENT_RUNTIME_CONTROL,
  EXPERIMENTAL_FLAG_WEBVIEW_PAGE_CONTROL,
} from '../../../shared/experimental-features';
import type { CapabilityActorKind, CapabilityRisk } from './types';

export * from './runtime';
export * from './types';
export * from './tab-capabilities';
export * from './page-capabilities';
export * from './node-capabilities';
export * from './plugin-capabilities';
export * from './plugin-page-capabilities';

let runtime: CapabilityRuntime | null = null;

const allowedRisks: Record<CapabilityActorKind, ReadonlySet<CapabilityRisk>> = {
  'canvas-agent': new Set(['read', 'operate', 'unsafe']),
  'pulse-cli': new Set(['read', 'operate']),
  test: new Set(['read', 'operate', 'unsafe']),
};

const pageOperationCapabilities = new Set([
  'browser.page.click',
  'browser.page.fill',
  'browser.page.press',
  'browser.page.scroll',
  'browser.page.wait_for',
  'browser.page.eval',
]);
const externalUnsafeCapabilities = new Set(['browser.page.eval', 'host.renderer.eval']);

export function getCanvasCapabilityRuntime(): CapabilityRuntime {
  runtime ??= new CapabilityRuntime(
    [
      ...createTabCapabilities(),
      ...createPageCapabilities(),
      ...createNodeCapabilities(),
      ...createPluginPageCapabilities(),
      ...createPluginCapabilities(),
    ],
    (capability, actor) => {
      if (
        !allowedRisks[actor.kind].has(capability.risk)
        && !(actor.kind === 'pulse-cli' && externalUnsafeCapabilities.has(capability.name))
      ) return false;
      if (
        capability.name === 'host.renderer.eval'
        && !getExperimentalFlagSync(EXPERIMENTAL_FLAG_AGENT_RUNTIME_CONTROL)
      ) return false;
      return !pageOperationCapabilities.has(capability.name)
        || getExperimentalFlagSync(EXPERIMENTAL_FLAG_WEBVIEW_PAGE_CONTROL);
    },
  );
  return runtime;
}
