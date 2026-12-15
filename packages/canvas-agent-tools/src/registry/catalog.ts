import { canHostProvide, type HostCapability } from '../caps.js';

export interface ToolCatalogEntry {
  readonly name: string;
  readonly category:
    | 'builtin'
    | 'canvas'
    | 'knowledge'
    | 'memory'
    | 'scheduled'
    | 'session'
    | 'web'
    | 'skill'
    | 'delegation'
    | 'artifact'
    | 'role'
    | 'terminal'
    | 'desktop-browser'
    | 'desktop-dock'
    | 'desktop-screen'
    | 'desktop-plugin'
    | 'desktop-webview';
  readonly requires: readonly HostCapability[];
  readonly aliases?: readonly string[];
  readonly defer_loading?: boolean;
  readonly capabilityName?: string;
  readonly mutating?: boolean;
}

/**
 * Single authoritative tool catalog shared across Mac Electron and VPS/Web hosts.
 * Host availability is derived strictly from `requires` + `provides` — never from
 * a hand-maintained divergence allowlist.
 */
export const SHARED_TOOL_CATALOG: readonly ToolCatalogEntry[] = [
  // Engine builtins (shared via pulse-coder-engine BuiltinToolsMap)
  { name: 'bash', category: 'builtin', requires: ['files'], mutating: true },
  { name: 'read', category: 'builtin', requires: ['files'] },
  { name: 'write', category: 'builtin', requires: ['files'], mutating: true },
  { name: 'edit', category: 'builtin', requires: ['files'], mutating: true },
  { name: 'ls', category: 'builtin', requires: ['files'] },
  { name: 'grep', category: 'builtin', requires: ['files'] },
  { name: 'clarify', category: 'builtin', requires: [], aliases: ['user_ask'] },

  // Core canvas tools (9 canonical tools shared via PulseStorage + BroadcastPort)
  { name: 'canvas_list_workspaces', category: 'canvas', requires: ['storage'], aliases: ['workspace_list'] },
  { name: 'canvas_get_overview', category: 'canvas', requires: ['storage'], aliases: ['canvas_read_context'] },
  { name: 'canvas_read_node', category: 'canvas', requires: ['storage'] },
  { name: 'canvas_create_node', category: 'canvas', requires: ['storage'], mutating: true },
  { name: 'canvas_update_node', category: 'canvas', requires: ['storage'], mutating: true },
  { name: 'canvas_delete_node', category: 'canvas', requires: ['storage'], mutating: true },
  { name: 'canvas_create_edge', category: 'canvas', requires: ['storage'], mutating: true },
  { name: 'canvas_delete_edge', category: 'canvas', requires: ['storage'], mutating: true },
  { name: 'canvas_arrange_nodes', category: 'canvas', requires: ['storage'], aliases: ['canvas_apply_layout'], mutating: true },

  // Extended pure-Node canvas / knowledge / session / artifact / role / skill / terminal tools
  { name: 'canvas_move_node', category: 'canvas', requires: ['storage'], defer_loading: true, mutating: true },
  { name: 'canvas_resize_node', category: 'canvas', requires: ['storage'], defer_loading: true, mutating: true },
  { name: 'canvas_read_layout', category: 'canvas', requires: ['storage'], defer_loading: true },
  { name: 'canvas_list_edges', category: 'canvas', requires: ['storage'], defer_loading: true },
  { name: 'canvas_update_edge', category: 'canvas', requires: ['storage'], defer_loading: true, mutating: true },
  { name: 'canvas_add_to_group', category: 'canvas', requires: ['storage'], defer_loading: true, mutating: true },
  { name: 'canvas_remove_from_group', category: 'canvas', requires: ['storage'], defer_loading: true, mutating: true },
  { name: 'canvas_create_shape', category: 'canvas', requires: ['storage'], defer_loading: true, mutating: true },
  { name: 'canvas_tag_node', category: 'canvas', requires: ['storage'], defer_loading: true, mutating: true },
  { name: 'canvas_search_nodes', category: 'canvas', requires: ['storage'], defer_loading: true },
  { name: 'canvas_patch_html_node', category: 'canvas', requires: ['storage'], defer_loading: true, mutating: true },
  { name: 'workspace_node_list', category: 'knowledge', requires: ['storage'], defer_loading: true },
  { name: 'workspace_node_get', category: 'knowledge', requires: ['storage'], defer_loading: true },
  { name: 'workspace_node_upsert', category: 'knowledge', requires: ['storage'], defer_loading: true, mutating: true },
  { name: 'knowledge_search_nodes', category: 'knowledge', requires: ['storage'], defer_loading: true },
  { name: 'knowledge_read_node', category: 'knowledge', requires: ['storage'], defer_loading: true },
  { name: 'knowledge_list_nodes', category: 'knowledge', requires: ['storage'], defer_loading: true },
  { name: 'knowledge_list_tags', category: 'knowledge', requires: ['storage'], defer_loading: true },
  { name: 'knowledge_analyze_image', category: 'knowledge', requires: ['storage', 'network'], defer_loading: true },
  { name: 'memory_list', category: 'memory', requires: ['storage'] },
  { name: 'memory_save', category: 'memory', requires: ['storage'], mutating: true },
  { name: 'memory_forget', category: 'memory', requires: ['storage'], mutating: true },
  { name: 'memory_adopt', category: 'memory', requires: ['storage'], defer_loading: true, mutating: true },
  { name: 'scheduled_list_tasks', category: 'scheduled', requires: ['storage'], aliases: ['scheduled_task_list'] },
  { name: 'scheduled_create_task', category: 'scheduled', requires: ['storage'], aliases: ['scheduled_task_create'], mutating: true },
  { name: 'scheduled_update_task', category: 'scheduled', requires: ['storage'], aliases: ['scheduled_task_update'], mutating: true },
  { name: 'scheduled_delete_task', category: 'scheduled', requires: ['storage'], mutating: true },
  { name: 'web_search', category: 'web', requires: ['network'], defer_loading: true },
  { name: 'web_fetch', category: 'web', requires: ['network'], defer_loading: true },
  { name: 'load_skill', category: 'skill', requires: ['files'] },
  { name: 'skill_save', category: 'skill', requires: ['files'], defer_loading: true, mutating: true },
  { name: 'skill_promote', category: 'skill', requires: ['files'], defer_loading: true, mutating: true },
  { name: 'delegate_to_workspace', category: 'delegation', requires: ['storage'] },
  { name: 'canvas_create_agent_node', category: 'terminal', requires: ['storage', 'pty'], defer_loading: true, mutating: true },
  { name: 'canvas_send_to_agent', category: 'terminal', requires: ['pty'], defer_loading: true, mutating: true },
  { name: 'worker_dispatch', category: 'terminal', requires: ['pty'], mutating: true },
  { name: 'worker_send', category: 'terminal', requires: ['pty'], mutating: true },
  { name: 'worker_read_output', category: 'terminal', requires: ['pty'] },
  { name: 'canvas_create_terminal_node', category: 'terminal', requires: ['storage', 'pty'], defer_loading: true, mutating: true },
  { name: 'dock_execute_terminal', category: 'terminal', requires: ['pty'], defer_loading: true, mutating: true },
  { name: 'session_search', category: 'session', requires: ['storage'], defer_loading: true },
  { name: 'session_summary', category: 'session', requires: ['storage'], defer_loading: true },
  { name: 'artifact_create', category: 'artifact', requires: ['storage'], defer_loading: true, mutating: true },
  { name: 'artifact_update', category: 'artifact', requires: ['storage'], defer_loading: true, mutating: true },
  { name: 'artifact_pin_to_canvas', category: 'artifact', requires: ['storage'], defer_loading: true, mutating: true },
  { name: 'chat_role_list', category: 'role', requires: ['storage'], defer_loading: true },
  { name: 'chat_role_save', category: 'role', requires: ['storage'], defer_loading: true, mutating: true },
  { name: 'image_analyze', category: 'web', requires: ['network'], defer_loading: true },
  { name: 'image_generate', category: 'web', requires: ['network'], defer_loading: true, mutating: true },
  { name: 'image_generate_from_mindmap', category: 'web', requires: ['storage', 'network'], defer_loading: true, mutating: true },
  { name: 'visual_render', category: 'web', requires: [], defer_loading: true },

  // Desktop-only capability tools (~22 tools: available locally on Mac; tools with a
  // registered Desktop runtime `capabilityName` can also execute via CapabilityRelay on
  // Cloud when Mac is online, returning `capability_unavailable` when Mac is offline).
  { name: 'browser_read_page', category: 'desktop-browser', requires: ['desktop.browser'], capabilityName: 'browser.page.read', defer_loading: true },
  { name: 'browser_read_selection', category: 'desktop-browser', requires: ['desktop.browser'], capabilityName: 'browser.page.selection', defer_loading: true },
  { name: 'browser_read_dom_selection', category: 'desktop-browser', requires: ['desktop.browser'], defer_loading: true },
  { name: 'dock_list_tabs', category: 'desktop-dock', requires: ['desktop.dock'], capabilityName: 'browser.tabs.list', defer_loading: true },
  { name: 'dock_read_tab', category: 'desktop-dock', requires: ['desktop.dock'], defer_loading: true },
  { name: 'dock_activate_tab', category: 'desktop-dock', requires: ['desktop.dock'], capabilityName: 'browser.tabs.activate', defer_loading: true, mutating: true },
  { name: 'dock_open_tab', category: 'desktop-dock', requires: ['desktop.dock'], capabilityName: 'browser.tabs.open', defer_loading: true, mutating: true },
  { name: 'browser_search_history', category: 'desktop-dock', requires: ['desktop.dock'], defer_loading: true },
  { name: 'screen_capture', category: 'desktop-screen', requires: ['desktop.screen'], defer_loading: true },
  { name: 'canvas_plugin_install', category: 'desktop-plugin', requires: ['desktop.plugin'], capabilityName: 'plugins.install', defer_loading: true, mutating: true },
  { name: 'canvas_plugin_node_read', category: 'desktop-plugin', requires: ['desktop.plugin'], defer_loading: true },
  { name: 'canvas_plugin_node_write', category: 'desktop-plugin', requires: ['desktop.plugin'], defer_loading: true, mutating: true },
  { name: 'canvas_plugin_node_action', category: 'desktop-plugin', requires: ['desktop.plugin'], defer_loading: true, mutating: true },
  { name: 'page_eval', category: 'desktop-webview', requires: ['desktop.webview_control'], capabilityName: 'browser.page.eval', defer_loading: true, mutating: true },
  { name: 'page_click', category: 'desktop-webview', requires: ['desktop.webview_control'], capabilityName: 'browser.page.click', defer_loading: true, mutating: true },
  { name: 'page_click_at', category: 'desktop-webview', requires: ['desktop.webview_control'], defer_loading: true, mutating: true },
  { name: 'page_fill', category: 'desktop-webview', requires: ['desktop.webview_control'], capabilityName: 'browser.page.fill', defer_loading: true, mutating: true },
  { name: 'page_press', category: 'desktop-webview', requires: ['desktop.webview_control'], capabilityName: 'browser.page.press', defer_loading: true, mutating: true },
  { name: 'page_scroll', category: 'desktop-webview', requires: ['desktop.webview_control'], capabilityName: 'browser.page.scroll', defer_loading: true, mutating: true },
  { name: 'page_wait_for', category: 'desktop-webview', requires: ['desktop.webview_control'], capabilityName: 'browser.page.wait_for', defer_loading: true },
  { name: 'page_run', category: 'desktop-webview', requires: ['desktop.webview_control'], defer_loading: true, mutating: true },
  { name: 'host_renderer_eval', category: 'desktop-webview', requires: ['desktop.host_eval'], capabilityName: 'host.renderer.eval', defer_loading: true, mutating: true },
];

const ALIAS_TO_CANONICAL = new Map<string, string>();
for (const entry of SHARED_TOOL_CATALOG) {
  ALIAS_TO_CANONICAL.set(entry.name, entry.name);
  for (const alias of entry.aliases ?? []) {
    ALIAS_TO_CANONICAL.set(alias, entry.name);
  }
}

export function resolveCanonicalToolName(name: string): string {
  return ALIAS_TO_CANONICAL.get(name) ?? name;
}

export function getCatalogEntry(name: string): ToolCatalogEntry | undefined {
  const canonical = resolveCanonicalToolName(name);
  return SHARED_TOOL_CATALOG.find((entry) => entry.name === canonical);
}

export function deriveHostToolAvailability(provides: ReadonlySet<HostCapability>): {
  available: string[];
  unavailable: string[];
} {
  const available: string[] = [];
  const unavailable: string[] = [];
  for (const entry of SHARED_TOOL_CATALOG) {
    if (canHostProvide(entry.requires, provides)) {
      available.push(entry.name);
    } else {
      unavailable.push(entry.name);
    }
  }
  return { available, unavailable };
}
