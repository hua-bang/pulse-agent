import { z } from 'zod';
import { unavailableCapabilityPort, type AgentCapabilityPort } from '../ports.js';
import { SHARED_TOOL_CATALOG, type ToolCatalogEntry } from './catalog.js';

export interface DesktopCapabilityToolDef {
  name: string;
  description: string;
  defer_loading: true;
  inputSchema: z.ZodTypeAny;
  execute: (input: Record<string, unknown>, context?: { abortSignal?: AbortSignal }) => Promise<unknown>;
}

const CAPABILITY_DESCRIPTIONS: Record<string, string> = {
  browser_read_page:
    'Read the active webpage content from a connected Desktop client embedded browser tab (requires an online Mac/Desktop client for this workspace).',
  browser_read_selection:
    'Read the currently selected text in a connected Desktop embedded browser tab.',
  browser_read_dom_selection:
    'Read the user-selected DOM element snapshot from a connected Desktop embedded browser tab.',
  dock_list_tabs:
    'List open RightDock browser/document tabs on a connected Desktop client.',
  dock_read_tab:
    'Read content from a specific RightDock tab on a connected Desktop client.',
  dock_activate_tab:
    'Activate a RightDock tab on a connected Desktop client.',
  dock_open_tab:
    'Open a URL or file in a RightDock tab on a connected Desktop client.',
  browser_search_history:
    'Search embedded browser history on a connected Desktop client.',
  screen_capture:
    'Capture a screenshot of the canvas or display via a connected Desktop client.',
  canvas_plugin_install:
    'Install a plugin package through a connected Desktop plugin runtime.',
  canvas_plugin_node_read:
    'Read plugin-owned state from a plugin canvas node via a connected Desktop client.',
  canvas_plugin_node_write:
    'Update plugin-owned state on a plugin canvas node via a connected Desktop client.',
  canvas_plugin_node_action:
    'Invoke a plugin-defined action on a plugin canvas node via a connected Desktop client.',
  page_eval: 'Evaluate JavaScript in a Desktop embedded browser page.',
  page_click: 'Click a selector in a Desktop embedded browser page.',
  page_click_at: 'Click coordinates in a Desktop embedded browser page.',
  page_fill: 'Fill an input in a Desktop embedded browser page.',
  page_press: 'Send a key press to a Desktop embedded browser page.',
  page_scroll: 'Scroll a Desktop embedded browser page.',
  page_wait_for: 'Wait for a selector or state in a Desktop embedded browser page.',
  page_run: 'Run a batched page control script in a Desktop embedded browser page.',
  host_renderer_eval: 'Inspect or evaluate the Desktop Electron renderer host.',
};

const CAPABILITY_SCHEMAS: Record<string, z.ZodTypeAny> = {
  browser_read_page: z.object({
    nodeId: z.string().optional().describe('Optional target iframe/tab node ID.'),
    workspaceId: z.string().optional().describe('Optional workspace ID.'),
    maxChars: z.number().int().positive().optional(),
  }),
  browser_read_selection: z.object({
    nodeId: z.string().optional(),
    workspaceId: z.string().optional(),
  }),
  browser_read_dom_selection: z.object({
    nodeId: z.string().optional(),
    workspaceId: z.string().optional(),
  }),
  dock_list_tabs: z.object({
    workspaceId: z.string().optional(),
  }),
  dock_read_tab: z.object({
    tabId: z.string().min(1),
    workspaceId: z.string().optional(),
  }),
  dock_activate_tab: z.object({
    tabId: z.string().min(1),
    workspaceId: z.string().optional(),
  }),
  dock_open_tab: z.object({
    url: z.string().min(1),
    title: z.string().optional(),
    workspaceId: z.string().optional(),
  }),
  browser_search_history: z.object({
    query: z.string().optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }),
  screen_capture: z.object({
    target: z.enum(['canvas', 'window', 'screen']).optional(),
  }),
};

const DEFAULT_PASSTHROUGH_SCHEMA = z.record(z.string(), z.unknown());

export const DESKTOP_CAPABILITY_CATALOG_ENTRIES: readonly ToolCatalogEntry[] = SHARED_TOOL_CATALOG.filter(
  (entry) => Boolean(entry.capabilityName),
);

/**
 * Builds executable tool wrappers for all desktop-capability tools backed by an
 * `AgentCapabilityPort` (such as `CapabilityRelay` on `vps-daemon`).
 *
 * Every tool remains registered in the tool table; when no capable Desktop
 * client is online, execution cleanly returns `{ ok: false, code: 'capability_unavailable', error }`.
 */
export function createDesktopCapabilityTools(options: {
  workspaceId: string;
  /** When set (e.g. share token), reject any workspaceId override outside this workspace. */
  allowedWorkspaceId?: string;
  capabilityPort?: AgentCapabilityPort;
  includeMutating?: boolean;
  signal?: AbortSignal;
}): Record<string, DesktopCapabilityToolDef> {
  const port = options.capabilityPort ?? unavailableCapabilityPort;
  const includeMutating = options.includeMutating ?? true;
  const allowedWorkspaceId = options.allowedWorkspaceId?.trim() || undefined;
  const tools: Record<string, DesktopCapabilityToolDef> = {};

  for (const entry of DESKTOP_CAPABILITY_CATALOG_ENTRIES) {
    if (!entry.capabilityName) continue;
    if (!includeMutating && entry.mutating) continue;
    const capabilityName = entry.capabilityName;
    tools[entry.name] = {
      name: entry.name,
      defer_loading: true,
      description: CAPABILITY_DESCRIPTIONS[entry.name] ?? `Invoke desktop capability "${capabilityName}".`,
      inputSchema: CAPABILITY_SCHEMAS[entry.name] ?? DEFAULT_PASSTHROUGH_SCHEMA,
      execute: async (input, context) => {
        const targetWorkspaceId =
          typeof input.workspaceId === 'string' && input.workspaceId.trim()
            ? input.workspaceId.trim()
            : options.workspaceId;
        if (allowedWorkspaceId && targetWorkspaceId !== allowedWorkspaceId) {
          return {
            ok: false,
            code: 'capability_forbidden',
            error: `Access denied: this token is scoped to workspace "${allowedWorkspaceId}".`,
          };
        }
        const scopedInput = allowedWorkspaceId
          ? { ...input, workspaceId: allowedWorkspaceId }
          : input;
        const result = await port.call(capabilityName, scopedInput, {
          workspaceId: targetWorkspaceId,
          actor: { kind: 'canvas-agent' },
          abortSignal: context?.abortSignal ?? options.signal,
        });
        if (!result.ok) {
          return {
            ok: false,
            code: result.error.code || 'capability_unavailable',
            error: result.error.message,
          };
        }
        return result.value && typeof result.value === 'object'
          ? { ok: true, ...(result.value as Record<string, unknown>) }
          : { ok: true, value: result.value };
      },
    };
  }

  return tools;
}
