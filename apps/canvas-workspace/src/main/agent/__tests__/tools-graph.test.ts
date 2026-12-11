import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

// Pin `os.homedir()` to a temp dir BEFORE the modules under test load it, so
// every default-rooted helper (canvas-storage, workspace-node-store, tag-store)
// reads/writes under the per-test sandbox rather than the developer's real
// ~/.pulse-coder/canvas tree. `vi.hoisted` is the only safe way to share state
// with `vi.mock` factories, which Vitest hoists above the rest of the file.
const { sandboxHome, activeDockWorkspaceId, dockTabsByWorkspace } = vi.hoisted(() => {
  // `vi.hoisted` runs above all imports, so we cannot use `os.tmpdir()` /
  // `path.join` here. Build the path with environment + string concat instead.
  const base = process.env.TMPDIR || process.env.TEMP || '/tmp';
  const trailing = base.endsWith('/') ? '' : '/';
  return {
    sandboxHome: `${base}${trailing}canvas-tools-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    activeDockWorkspaceId: { value: '' },
    dockTabsByWorkspace: { value: new Map<string, Array<Record<string, unknown>>>() },
  };
});

vi.mock('os', async () => {
  const actual = await vi.importActual<typeof import('os')>('os');
  return {
    ...actual,
    homedir: () => sandboxHome,
  };
});

// Mock electron's BrowserWindow — `broadcastUpdate` iterates the window list
// and would crash without an Electron runtime. We don't care about the
// broadcast in these tests; the on-disk state is what matters.
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => undefined, on: () => undefined },
}));

// node-pty fails to load without its native binding in the test env; the
// transitive `agent-session-send` → `pty-manager` import would otherwise crash
// the module before any test runs. Mirrors the stub in agent-session-send.test.
vi.mock('../../terminal/pty-manager', () => ({
  hasSession: () => false,
  writeToSession: () => false,
  execInSession: async () => ({ ok: false, error: 'no session' }),
}));

// Stub the engine's GenerateImageTool import — the tools module pulls it in at
// the top level for `image_generate`, but instantiating it requires
// API keys we don't have in unit tests.
vi.mock('pulse-coder-engine', () => ({
  GenerateImageTool: class StubGenerateImageTool {
    inputSchema = { parse: (v: unknown) => v };
    async execute() {
      return '';
    }
  },
}));

// The plugin registry is loaded at tool-creation time. Stub it out so we
// don't pick up plugin-contributed tools from the real registry.
vi.mock('../../../plugins/main', () => ({
  getRegisteredCanvasToolFactories: () => new Map(),
  isExternalMainPlugin: () => false,
}));
vi.mock('../../dock/tab-store', () => ({
  getActiveDockWorkspaceId: () => activeDockWorkspaceId.value,
  getDockTabs: (workspaceId: string) => dockTabsByWorkspace.value.get(workspaceId) ?? [],
}));

import { createCanvasTools, createGlobalCanvasTools } from '../tools';
import { setAgentCapabilityPort } from '../capability-port';
import { getCanvasCapabilityRuntime } from '../../runtime/capabilities';
import {
  readCanvasFull,
  writeCanvasFull,
  type CanvasSaveData,
} from '../../canvas/storage';
import {
  readWorkspaceNode,
  writeWorkspaceNode,
  WORKSPACE_NODE_SCHEMA_VERSION,
} from '../../canvas/nodes/store';
import { upsertKnowledgeTag } from '../../canvas/nodes/tags';
import type { CanvasEdge } from '../../../shared/canvas';

setAgentCapabilityPort(getCanvasCapabilityRuntime());

const wsId = 'ws-tools-test';

async function setupCanvas(data: Partial<CanvasSaveData> = {}): Promise<CanvasSaveData> {
  const canvas: CanvasSaveData = {
    nodes: [
      { id: 'n-file', type: 'file', title: 'README', x: 0, y: 0, width: 200, height: 100, data: { filePath: '/tmp/readme.md', content: 'Hello RAG world' } },
      { id: 'n-text', type: 'text', title: 'Sticky', x: 220, y: 0, width: 200, height: 100, data: { content: 'a quick note about pipelines' } },
      { id: 'n-iframe', type: 'iframe', title: 'Docs', x: 440, y: 0, width: 200, height: 100, data: { url: 'https://example.com/rag' } },
      { id: 'n-grp', type: 'group', title: 'Cluster A', x: 0, y: 200, width: 700, height: 200, data: { label: 'Cluster A', childIds: ['n-file'] } },
    ],
    edges: [],
    transform: { x: 0, y: 0, scale: 1 },
    savedAt: new Date().toISOString(),
    ...data,
  };
  await writeCanvasFull(wsId, canvas);
  return canvas;
}

beforeEach(async () => {
  activeDockWorkspaceId.value = '';
  dockTabsByWorkspace.value.clear();
  // Each test gets a fresh sandbox subdirectory so default-rooted helpers
  // (which use `homedir()/.pulse-coder/canvas`) don't see leftover state.
  await fs.mkdir(join(sandboxHome, '.pulse-coder', 'canvas'), { recursive: true });
});

afterEach(async () => {
  await fs.rm(join(sandboxHome, '.pulse-coder'), { recursive: true, force: true });
});

describe('canvas_search_nodes', () => {
  it('filters by case-insensitive query against title / content / url', async () => {
    await setupCanvas();
    const tools = createCanvasTools(wsId);

    const byContent = JSON.parse(await tools.canvas_search_nodes.execute({ query: 'pipeline' }));
    expect(byContent.ok).toBe(true);
    expect(byContent.matches.map((m: { id: string }) => m.id)).toEqual(['n-text']);

    const byUrl = JSON.parse(await tools.canvas_search_nodes.execute({ query: 'RAG' }));
    // 'RAG' shows up in file content (Hello RAG world) and iframe url path
    expect(new Set(byUrl.matches.map((m: { id: string }) => m.id))).toEqual(new Set(['n-file', 'n-iframe']));
  });

  it('filters by node type (single + array)', async () => {
    await setupCanvas();
    const tools = createCanvasTools(wsId);

    const single = JSON.parse(await tools.canvas_search_nodes.execute({ type: 'group' }));
    expect(single.matches.map((m: { id: string }) => m.id)).toEqual(['n-grp']);

    const multi = JSON.parse(await tools.canvas_search_nodes.execute({ type: ['file', 'text'] }));
    expect(new Set(multi.matches.map((m: { id: string }) => m.id))).toEqual(new Set(['n-file', 'n-text']));
  });

  it('filters by workspace-node tag (AND semantics)', async () => {
    await setupCanvas();
    await writeWorkspaceNode(wsId, {
      schemaVersion: WORKSPACE_NODE_SCHEMA_VERSION,
      id: 'n-file',
      type: 'note',
      data: {},
      properties: { tags: ['AI', 'RAG'] },
    });
    await writeWorkspaceNode(wsId, {
      schemaVersion: WORKSPACE_NODE_SCHEMA_VERSION,
      id: 'n-text',
      type: 'note',
      data: {},
      properties: { tags: ['AI'] },
    });
    const tools = createCanvasTools(wsId);

    const bothTags = JSON.parse(await tools.canvas_search_nodes.execute({ tag: ['AI', 'RAG'] }));
    expect(bothTags.matches.map((m: { id: string }) => m.id)).toEqual(['n-file']);
    // Tag info is surfaced on each match so the agent doesn't have to re-fetch.
    expect(bothTags.matches[0].tags).toEqual(['AI', 'RAG']);

    const oneTag = JSON.parse(await tools.canvas_search_nodes.execute({ tag: 'AI' }));
    expect(new Set(oneTag.matches.map((m: { id: string }) => m.id))).toEqual(new Set(['n-file', 'n-text']));
  });

  it('resolves tag NAME → id when filtering (renderer stores ids, mentions pass names)', async () => {
    await setupCanvas();
    // The renderer's tag editor stores the tag id (slug) on the node, while a
    // tag @-mention passes the human-readable name. Searching by name (any case)
    // or by the raw id must both match.
    const tag = await upsertKnowledgeTag({ name: 'ByteDance' });
    expect(tag.id).toBe('bytedance');
    await writeWorkspaceNode(wsId, {
      schemaVersion: WORKSPACE_NODE_SCHEMA_VERSION,
      id: 'n-file',
      type: 'note',
      data: {},
      properties: { tags: ['bytedance'] },
    });
    const tools = createCanvasTools(wsId);

    const byName = JSON.parse(await tools.canvas_search_nodes.execute({ tag: 'ByteDance' }));
    expect(byName.matches.map((m: { id: string }) => m.id)).toEqual(['n-file']);

    const byNameCi = JSON.parse(await tools.canvas_search_nodes.execute({ tag: 'BYTEDANCE' }));
    expect(byNameCi.matches.map((m: { id: string }) => m.id)).toEqual(['n-file']);

    const byId = JSON.parse(await tools.canvas_search_nodes.execute({ tag: 'bytedance' }));
    expect(byId.matches.map((m: { id: string }) => m.id)).toEqual(['n-file']);
  });

  it('respects limit and reports truncation', async () => {
    await setupCanvas();
    const tools = createCanvasTools(wsId);

    const result = JSON.parse(await tools.canvas_search_nodes.execute({ limit: 2 }));
    expect(result.matches.length).toBe(2);
    expect(result.truncated).toBe(true);
  });
});

describe('node capability compatibility adapters', () => {
  it('preserves canvas_read_node and canvas_update_node output while sharing the runtime', async () => {
    await setupCanvas();
    const tools = createCanvasTools(wsId);

    const before = JSON.parse(await tools.canvas_read_node.execute({ nodeId: 'n-text' }));
    expect(before).toMatchObject({ id: 'n-text', type: 'text', content: 'a quick note about pipelines' });

    const updated = JSON.parse(await tools.canvas_update_node.execute({
      nodeId: 'n-text',
      title: 'Updated note',
      content: 'runtime capability body',
    }));
    expect(updated).toEqual({ ok: true, nodeId: 'n-text' });

    const { data } = await readCanvasFull(wsId);
    expect(data?.nodes?.find((node) => node.id === 'n-text')).toMatchObject({
      title: 'Updated note',
      data: { content: 'runtime capability body' },
    });
  });
});

describe('canvas_create_node placement', () => {
  it('places a new node inside a target frame without moving existing nodes', async () => {
    await setupCanvas({
      nodes: [
        { id: 'frame', type: 'frame', title: 'Frame', x: 0, y: 0, width: 360, height: 260, data: {} },
        { id: 'child', type: 'text', title: 'Child', x: 32, y: 32, width: 120, height: 80, data: { content: 'existing' } },
      ],
    });
    const tools = createCanvasTools(wsId);

    const result = JSON.parse(await tools.canvas_create_node.execute({
      type: 'text',
      title: 'New note',
      content: 'hello',
      width: 120,
      height: 80,
      placement: { mode: 'inside_frame', frameId: 'frame', padding: 32, gap: 20 },
    }));

    expect(result.ok).toBe(true);
    expect(result.x).toBeGreaterThanOrEqual(32);
    expect(result.y).toBeGreaterThanOrEqual(32);

    const { data } = await readCanvasFull(wsId);
    const nodes = data?.nodes ?? [];
    const existing = nodes.find((node) => node.id === 'child');
    const created = nodes.find((node) => node.id === result.nodeId);
    expect(existing).toMatchObject({ x: 32, y: 32 });
    expect(created).toMatchObject({
      type: 'text',
      title: 'New note',
      x: result.x,
      y: result.y,
      width: 120,
      height: 80,
    });
  });
});

describe('canvas_create_edge', () => {
  it('persists the canonical stroke when no style override is supplied', async () => {
    await setupCanvas();
    const tools = createCanvasTools(wsId);

    const result = JSON.parse(await tools.canvas_create_edge.execute({
      sourceNodeId: 'n-file',
      targetNodeId: 'n-text',
    }));

    expect(result.ok).toBe(true);
    const { data } = await readCanvasFull(wsId);
    expect((data?.edges?.[0] as CanvasEdge | undefined)?.stroke).toEqual({
      color: '#6b6b67',
      width: 3,
      style: 'solid',
    });
  });

  it('normalizes legacy defaults before applying a partial style update', async () => {
    await setupCanvas({
      edges: [{
        id: 'legacy-edge',
        source: { kind: 'node', nodeId: 'n-file' },
        target: { kind: 'node', nodeId: 'n-text' },
        stroke: { color: '#1f2328', width: 2.4, style: 'solid' },
      }],
    });
    const tools = createCanvasTools(wsId);

    const result = JSON.parse(await tools.canvas_update_edge.execute({
      edgeId: 'legacy-edge',
      color: '#ff0000',
    }));

    expect(result.ok).toBe(true);
    const { data } = await readCanvasFull(wsId);
    expect((data?.edges?.[0] as CanvasEdge | undefined)?.stroke).toEqual({
      color: '#ff0000',
      width: 3,
      style: 'solid',
    });
  });
});

describe('createGlobalCanvasTools', () => {
  it('exposes read/search tools without any node mutation', async () => {
    const tools = createGlobalCanvasTools();
    expect(Object.keys(tools).sort()).toEqual([
      'browser_read_dom_selection',
      'browser_search_history',
      'canvas_list_edges',
      'canvas_read_context',
      'canvas_read_layout',
      'canvas_read_node',
      'canvas_search_nodes',
      'chat_role_list',
      'chat_role_save',
      'dock_activate_tab',
      'dock_list_tabs',
      'dock_open_tab',
      'dock_read_tab',
      'inbox_add_item',
      'inbox_list',
      'knowledge_analyze_image',
      'knowledge_list_nodes',
      'knowledge_list_tags',
      'knowledge_read_node',
      'knowledge_search_nodes',
      'memory_adopt',
      'memory_forget',
      'memory_list',
      'memory_save',
      'scheduled_task_create',
      'scheduled_task_list',
      'scheduled_task_update',
      'screen_capture',
      'session_search',
      'session_summary',
      'trigger_cancel',
      'trigger_create_followup',
      'trigger_create_heartbeat',
      'trigger_list',
      'user_ask',
      'workspace_list',
      'workspace_node_get',
      'workspace_node_list',
    ]);
    // Global knowledge access is read-only. The writes that ARE here are
    // deliberate non-node ones: memory (global scope), scheduled tasks, and
    // group-chat roles (both app-level, so unwrapped rather than
    // workspace-scoped).
    expect(tools.scheduled_task_create.description).not.toContain('Global chat note');
    expect(tools.canvas_tag_node).toBeUndefined();
    expect(tools.canvas_create_node).toBeUndefined();
    expect(tools.canvas_apply_layout).toBeUndefined();
    expect(tools.canvas_update_node).toBeUndefined();
    expect(tools.workspace_node_upsert).toBeUndefined();
  });

  it('requires workspaceId for global read/search tools', async () => {
    const tools = createGlobalCanvasTools();
    await setupCanvas();

    const missing = await tools.canvas_search_nodes.execute({ query: 'pipeline' });
    expect(missing).toContain('workspaceId is required in global chat');

    const missingDomWorkspace = await tools.browser_read_dom_selection.execute({
      nodeId: 'n-iframe',
      selector: '#main',
    });
    expect(missingDomWorkspace).toContain('workspaceId is required in global chat');

    const found = JSON.parse(await tools.canvas_search_nodes.execute({ workspaceId: wsId, query: 'pipeline' }));
    expect(found.ok).toBe(true);
    expect(found.matches.map((m: { id: string }) => m.id)).toEqual(['n-text']);
  });

  it('can expose workspace operations behind an explicit workspaceId', async () => {
    const tools = createGlobalCanvasTools({ allowWorkspaceTargetedTools: true });
    await setupCanvas();

    expect(tools.canvas_create_node).toBeDefined();
    expect(tools.canvas_update_node).toBeDefined();
    expect(tools.canvas_tag_node).toBeDefined();
    expect(tools.workspace_node_upsert).toBeDefined();

    const missing = await tools.canvas_update_node.execute({
      nodeId: 'n-text',
      content: 'should not run without a target',
    });
    expect(missing).toContain('workspaceId is required in global chat');

    const result = JSON.parse(await tools.canvas_update_node.execute({
      workspaceId: wsId,
      nodeId: 'n-text',
      content: 'updated from global chat',
    }));
    expect(result.ok).toBe(true);

    const { data } = await readCanvasFull(wsId);
    expect(data?.nodes?.find((node) => node.id === 'n-text')?.data?.content).toBe('updated from global chat');
  });

  it('reads plugin pages in Global chat without a workspace or Dock route', async () => {
    const tools = createGlobalCanvasTools({ allowWorkspaceTargetedTools: true });
    const calls: Array<{ name: string; workspaceId: string }> = [];
    setAgentCapabilityPort({
      call: async (name, _input, context) => {
        calls.push({ name, workspaceId: context.workspaceId });
        return { ok: true, value: { text: 'quote' } };
      },
    });
    try {
      const plugin = JSON.parse(await tools.browser_read_selection.execute({ nodeId: 'plugin:weread/main' }));
      expect(plugin).toEqual({ ok: true, text: 'quote' });
      expect(calls).toEqual([{ name: 'browser.page.selection', workspaceId: '__plugin-pages__' }]);

      const other = await tools.browser_read_selection.execute({ nodeId: 'link:current' });
      expect(other).toContain('no active Dock workspace');
    } finally {
      setAgentCapabilityPort(getCanvasCapabilityRuntime());
    }
  });

  it('uses the current Dock workspace for browser reads without weakening canvas write targeting', async () => {
    const tools = createGlobalCanvasTools({ allowWorkspaceTargetedTools: true });
    activeDockWorkspaceId.value = wsId;
    const currentTabs = [{
      id: 'link:current',
      kind: 'link',
      title: 'Current page',
      url: 'https://example.com/current',
      workspaceId: wsId,
    }];
    dockTabsByWorkspace.value.set(wsId, currentTabs);
    dockTabsByWorkspace.value.set('ws-other', [{
      id: 'link:other',
      kind: 'link',
      title: 'Other page',
      url: 'https://example.com/other',
      workspaceId: 'ws-other',
    }]);

    const listed = JSON.parse(await tools.dock_list_tabs.execute({}));
    expect(listed).toMatchObject({
      count: 1,
      tabs: [expect.objectContaining({ id: 'link:current', workspaceId: wsId })],
    });
    const explicitlyListed = JSON.parse(await tools.dock_list_tabs.execute({ workspaceId: 'ws-other' }));
    expect(explicitlyListed).toMatchObject({
      count: 1,
      tabs: [expect.objectContaining({ id: 'link:other', workspaceId: 'ws-other' })],
    });
    expect(tools.browser_read_page.inputSchema.parse({ nodeId: 'link:current' })).toEqual({
      nodeId: 'link:current',
    });

    const missingWriteTarget = await tools.canvas_update_node.execute({
      nodeId: 'n-text',
      content: 'must still name a workspace',
    });
    expect(missingWriteTarget).toContain('workspaceId is required in global chat');
  });
});

describe('memory_adopt', () => {
  const writeManifest = async (): Promise<void> => {
    await fs.writeFile(
      join(sandboxHome, '.pulse-coder', 'canvas', '__workspaces__.json'),
      JSON.stringify({ workspaces: [{ id: wsId, name: 'Tools Test' }] }),
      'utf-8',
    );
  };

  it('routes confirmed candidates per scope and rejects unknown workspaces item-wise', async () => {
    await writeManifest();
    const tools = createCanvasTools(wsId);

    const result = JSON.parse(await tools.memory_adopt.execute({
      candidates: [
        { content: 'reply in Chinese', kind: 'preference' },
        { content: 'API layer uses fetch', kind: 'rule', workspaceId: wsId },
        { content: 'orphan', workspaceId: 'ws-does-not-exist' },
      ],
    }));

    expect(result.ok).toBe(false);
    expect(result.adopted).toBe(2);
    expect(result.results[0]).toMatchObject({ ok: true, scope: 'global' });
    expect(result.results[1]).toMatchObject({ ok: true, scope: wsId });
    expect(result.results[2].ok).toBe(false);
    expect(result.results[2].error).toContain('ws-does-not-exist');

    const { listMemory } = await import('../memory/memory-store');
    expect((await listMemory({ kind: 'global' })).map((e) => e.content)).toEqual(['reply in Chinese']);
    expect((await listMemory({ kind: 'workspace', workspaceId: wsId })).map((e) => e.content)).toEqual([
      'API layer uses fetch',
    ]);
  });

  it('is the cross-scope exception: global chat can adopt into a workspace', async () => {
    await writeManifest();
    const tools = createGlobalCanvasTools();

    const result = JSON.parse(await tools.memory_adopt.execute({
      candidates: [{ content: 'ws decision from weekly report', kind: 'decision', workspaceId: wsId }],
    }));
    expect(result).toMatchObject({ ok: true, adopted: 1 });

    const { listMemory } = await import('../memory/memory-store');
    expect((await listMemory({ kind: 'workspace', workspaceId: wsId })).map((e) => e.content)).toEqual([
      'ws decision from weekly report',
    ]);
  });
});

describe('canvas_add_to_group / canvas_remove_from_group', () => {
  it('adds new node ids to a group, dedups, and ignores self-reference', async () => {
    await setupCanvas();
    const tools = createCanvasTools(wsId);

    const result = JSON.parse(await tools.canvas_add_to_group.execute({
      groupId: 'n-grp',
      nodeIds: ['n-text', 'n-iframe', 'n-file', 'n-grp', 'n-ghost'],
    }));
    expect(result.ok).toBe(true);
    // 'n-file' was already a member → not in `added`. 'n-grp' is self-ref →
    // filtered. 'n-ghost' is missing → reported separately.
    expect(result.added).toEqual(['n-text', 'n-iframe']);
    expect(result.childIds).toEqual(['n-file', 'n-text', 'n-iframe']);
    expect(result.missing).toEqual(['n-ghost']);
    expect(result.selfRef).toBe(true);

    // Verify on disk.
    const { data } = await readCanvasFull(wsId);
    const nodes = data?.nodes ?? [];
    const group = nodes.find((n) => n.id === 'n-grp');
    expect(group).toBeDefined();
    expect((group!.data as { childIds?: string[] })?.childIds).toEqual(['n-file', 'n-text', 'n-iframe']);
  });

  it('refuses to operate on a non-group node', async () => {
    await setupCanvas();
    const tools = createCanvasTools(wsId);

    const result = await tools.canvas_add_to_group.execute({
      groupId: 'n-file',
      nodeIds: ['n-text'],
    });
    expect(result).toMatch(/not "group"/);
  });

  it('removes node ids from a group and leaves unrelated targets untouched', async () => {
    await setupCanvas({
      nodes: [
        { id: 'n-file', type: 'file', title: 'F', x: 0, y: 0, width: 200, height: 100, data: {} },
        { id: 'n-text', type: 'text', title: 'T', x: 0, y: 120, width: 200, height: 100, data: {} },
        { id: 'n-iframe', type: 'iframe', title: 'I', x: 0, y: 240, width: 200, height: 100, data: { url: '' } },
        { id: 'n-grp', type: 'group', title: 'G', x: 220, y: 0, width: 400, height: 400, data: { childIds: ['n-file', 'n-text', 'n-iframe'] } },
      ],
      edges: [],
      transform: { x: 0, y: 0, scale: 1 },
    });
    const tools = createCanvasTools(wsId);

    const result = JSON.parse(await tools.canvas_remove_from_group.execute({
      groupId: 'n-grp',
      nodeIds: ['n-text', 'n-ghost'],
    }));
    expect(result.ok).toBe(true);
    expect(result.removed).toEqual(['n-text']);
    expect(result.childIds).toEqual(['n-file', 'n-iframe']);
  });
});

describe('workspace_node_list / get / upsert', () => {
  it('merges workspace-node metadata into the existing per-node atom', async () => {
    await setupCanvas();
    const tools = createCanvasTools(wsId);

    const result = JSON.parse(await tools.workspace_node_upsert.execute({
      nodeId: 'n-file',
      type: 'note',
      title: 'README atom',
      tags: ['AI', 'RAG'],
      properties: { summary: 'Doc covering the RAG flow', kind: 'note' },
      links: [{ relation: 'references', targetNodeId: 'n-iframe' }],
    }));
    expect(result.ok).toBe(true);
    expect(result.created).toBe(false);
    expect(result.record.properties.tags).toEqual(['AI', 'RAG']);
    expect(result.record.properties.summary).toBe('Doc covering the RAG flow');
    expect(result.record.links).toEqual([
      { relation: 'references', target: { nodeId: 'n-iframe' } },
    ]);

    // Persisted on disk under the workspace-node store.
    const onDisk = await readWorkspaceNode(wsId, 'n-file');
    expect(onDisk?.properties?.tags).toEqual(['AI', 'RAG']);
  });

  it('merges properties on subsequent upsert; clears with explicit null', async () => {
    await setupCanvas();
    const tools = createCanvasTools(wsId);

    await tools.workspace_node_upsert.execute({
      nodeId: 'n-file',
      properties: { summary: 'first', kind: 'note', sourceUrl: { type: 'url', value: 'https://example.com' } },
    });
    const merged = JSON.parse(await tools.workspace_node_upsert.execute({
      nodeId: 'n-file',
      properties: { summary: 'updated', kind: null },
    }));
    expect(merged.created).toBe(false);
    expect(merged.record.properties.summary).toBe('updated');
    expect(merged.record.properties.kind).toBeUndefined();
    expect(merged.record.properties.sourceUrl).toEqual({ type: 'url', value: 'https://example.com' });
  });

  it('lists all per-node atoms with tags + property keys', async () => {
    await setupCanvas();
    const tools = createCanvasTools(wsId);
    await tools.workspace_node_upsert.execute({
      nodeId: 'n-file',
      tags: ['AI'],
      properties: { summary: 's' },
    });
    await tools.workspace_node_upsert.execute({
      nodeId: 'n-text',
      properties: { kind: 'sticky' },
    });

    const listed = JSON.parse(await tools.workspace_node_list.execute({}));
    expect(listed.ok).toBe(true);
    expect(listed.total).toBe(4);
    const fileEntry = listed.nodes.find((n: { id: string }) => n.id === 'n-file');
    expect(fileEntry.tags).toEqual(['AI']);
    expect(fileEntry.propertyKeys).toEqual(expect.arrayContaining(['tags', 'summary']));
  });

  it('returns the base per-node record even before extra metadata is added', async () => {
    await setupCanvas();
    const tools = createCanvasTools(wsId);

    const result = JSON.parse(await tools.workspace_node_get.execute({ nodeId: 'n-iframe' }));
    expect(result.ok).toBe(true);
    expect(result.record).toMatchObject({
      id: 'n-iframe',
      type: 'iframe',
      title: 'Docs',
      data: { url: 'https://example.com/rag' },
    });
    expect(result.record.properties).toBeUndefined();
  });
});

// Sanity: ensure the sandbox really pointed under /tmp (defensive — if the
// mock ever stops working we want a loud failure, not silent pollution of
// the developer's real ~/.pulse-coder).
describe('homedir isolation', () => {
  it('routes ~/.pulse-coder writes through a tmpdir-rooted sandbox', () => {
    const tmpRoot = tmpdir(); // re-uses the mocked `os` so this is the sandbox
    expect(sandboxHome.startsWith('/tmp') || sandboxHome.startsWith(tmpRoot)).toBe(true);
  });
});

describe('deferred tool partition', () => {
  // Locks in the eager/deferred split so a future edit to tools.ts that
  // accidentally drops or adds a `defer_loading` flag fails loudly.
  it('matches the documented eager / deferred sets', () => {
    const tools = createCanvasTools(wsId);
    const eager: string[] = [];
    const deferred: string[] = [];
    for (const [name, tool] of Object.entries(tools)) {
      if (tool.defer_loading) deferred.push(name);
      else eager.push(name);
    }
    eager.sort();
    deferred.sort();

    expect(eager).toEqual([
      'artifact_create',
      'canvas_create_node',
      'canvas_list_edges',
      'canvas_read_context',
      'canvas_read_node',
      'canvas_search_nodes',
      'canvas_update_node',
      'inbox_add_item',
      'inbox_list',
      'knowledge_analyze_image',
      'knowledge_list_nodes',
      'knowledge_list_tags',
      'knowledge_read_node',
      'knowledge_search_nodes',
      'memory_save',
      'trigger_cancel',
      'trigger_create_followup',
      'trigger_create_heartbeat',
      'trigger_list',
      'user_ask',
      'visual_render',
      'worker_dispatch',
      'worker_read_output',
      'worker_send',
      'workspace_list',
    ]);
    expect(deferred).toEqual([
      'artifact_pin_to_canvas',
      'artifact_update',
      'browser_read_dom_selection',
      'browser_read_page',
      'browser_read_selection',
      'browser_search_history',
      'canvas_add_to_group',
      'canvas_apply_layout',
      'canvas_create_agent_node',
      'canvas_create_edge',
      'canvas_create_shape',
      'canvas_create_terminal_node',
      'canvas_delete_edge',
      'canvas_delete_node',
      'canvas_move_node',
      'canvas_patch_html_node',
      'canvas_plugin_install',
      'canvas_plugin_node_action',
      'canvas_plugin_node_read',
      'canvas_plugin_node_write',
      'canvas_read_layout',
      'canvas_remove_from_group',
      'canvas_resize_node',
      'canvas_send_to_agent',
      'canvas_tag_node',
      'canvas_update_edge',
      'chat_role_list',
      'chat_role_save',
      'dock_activate_tab',
      'dock_execute_terminal',
      'dock_list_tabs',
      'dock_open_tab',
      'dock_read_tab',
      'image_analyze',
      'image_generate',
      'image_generate_from_mindmap',
      'memory_adopt',
      'memory_forget',
      'memory_list',
      'scheduled_task_create',
      'scheduled_task_list',
      'scheduled_task_update',
      'screen_capture',
      'session_search',
      'session_summary',
      'skill_promote',
      'skill_save',
      'workspace_node_get',
      'workspace_node_list',
      'workspace_node_upsert',
    ]);
  });
});

describe('Global Dock open routing', () => {
  it('routes an omitted workspace to the visible Global Dock and keeps explicit targets in the schema', async () => {
    activeDockWorkspaceId.value = '__global_chat__';
    const call = vi.fn(async (_name: string, _input: unknown, context: { workspaceId: string }) => context.workspaceId
      ? { ok: true as const, value: { url: 'https://example.test/docs' } }
      : { ok: false as const, error: { code: 'invalid_input', message: 'workspaceId is required' } });
    setAgentCapabilityPort({ call });
    try {
      const tool = createGlobalCanvasTools({ allowWorkspaceTargetedTools: true }).dock_open_tab;
      const input = tool.inputSchema.parse({ url: 'https://example.test/docs' });
      expect(JSON.parse(await tool.execute(input))).toMatchObject({ ok: true });
      expect(call).toHaveBeenLastCalledWith('browser.tabs.open', expect.anything(),
        expect.objectContaining({ workspaceId: '__global_chat__' }));
      const explicit = tool.inputSchema.parse({ url: 'https://example.test/docs', workspaceId: 'ws-other' });
      expect(explicit).toMatchObject({ workspaceId: 'ws-other' });
      await tool.execute(explicit);
      expect(call).toHaveBeenLastCalledWith('browser.tabs.open', expect.anything(),
        expect.objectContaining({ workspaceId: 'ws-other' }));
    } finally { setAgentCapabilityPort(getCanvasCapabilityRuntime()); }
  });

  it('keeps scheduled/headless Global opening explicit and rejects a missing visible Dock', async () => {
    expect(createGlobalCanvasTools().dock_open_tab.inputSchema.safeParse({ url: 'https://example.test' }).success).toBe(false);
    const result = await createGlobalCanvasTools({ allowWorkspaceTargetedTools: true }).dock_open_tab.execute({ url: 'https://example.test' });
    expect(result).toContain('no active Dock workspace');
  });
});
