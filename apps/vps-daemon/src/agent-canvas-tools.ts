import { randomUUID } from 'node:crypto';
import {
  CORE_CANVAS_TOOL_NAMES,
  writeCanvasGuarded,
  type BroadcastPort,
  type CoreCanvasToolName,
} from '@pulse-coder/canvas-agent-tools';
import type { PulseStorage } from '@pulse-coder/storage';
import { createCanvasCompatibilityStore, type LegacyCanvas } from '@pulse-coder/storage/canvas';
import { readFederatedCanvasDoc, type FederatedWorkspaceRef } from './agent-delegate.js';

interface CanvasNodeRecord {
  id: string;
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  title?: string;
  content?: string;
  url?: string;
  filePath?: string;
  color?: string;
  [key: string]: unknown;
}

interface CanvasEdgeRecord {
  id: string;
  fromNode: string;
  toNode: string;
  label?: string;
  [key: string]: unknown;
}

export type CanvasAgentToolName = CoreCanvasToolName | 'canvas_create_agent_node';

export const CANVAS_AGENT_TOOL_NAMES = new Set<string>([...CORE_CANVAS_TOOL_NAMES, 'canvas_create_agent_node']);

const GLOBAL_CHAT_SCOPE_ID = '__global_chat__';

async function readWorkspaceManifest(
  storage: PulseStorage,
): Promise<Array<{ id: string; name: string }>> {
  try {
    const store = createCanvasCompatibilityStore(storage.canvas);
    const raw = (await store.readCanvas('__workspaces__')) as unknown as {
      workspaces?: Array<{ id?: unknown; name?: unknown }>;
    } | null;
    if (!Array.isArray(raw?.workspaces)) return [];
    return raw.workspaces
      .filter((w): w is { id: string; name?: string } => typeof w?.id === 'string' && w.id.length > 0)
      .map((w) => ({ id: w.id, name: typeof w.name === 'string' && w.name.trim() ? w.name.trim() : w.id }));
  } catch {
    return [];
  }
}

function edgeConnectsNode(edge: CanvasEdgeRecord, nodeId: string): boolean {
  if (edge.fromNode === nodeId || edge.toNode === nodeId) return true;
  const source = edge.source as { nodeId?: string } | undefined;
  const target = edge.target as { nodeId?: string } | undefined;
  return source?.nodeId === nodeId || target?.nodeId === nodeId;
}

function buildNodeData(type: string, input: Record<string, unknown>, title: string): Record<string, unknown> {
  switch (type) {
    case 'url':
    case 'iframe':
      return { url: typeof input.url === 'string' ? input.url : '' };
    case 'file':
      return {
        filePath: typeof input.filePath === 'string' ? input.filePath : '',
        ...(typeof input.content === 'string' ? { content: input.content } : {}),
      };
    case 'image':
      return { filePath: typeof input.filePath === 'string' ? input.filePath : '' };
    case 'mindmap': {
      const items = Array.isArray(input.children)
        ? input.children
            .filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
            .map((label) => ({ id: `mm-${randomUUID().slice(0, 8)}`, text: label.trim(), children: [] }))
        : [];
      return {
        root: {
          id: `mm-${randomUUID().slice(0, 8)}`,
          text: title || 'Mind Map',
          children: items,
        },
      };
    }
    case 'terminal':
      return {
        ...(typeof input.cwd === 'string' && input.cwd.trim() ? { cwd: input.cwd.trim() } : {}),
      };
    case 'agent': {
      const prompt = typeof input.prompt === 'string' ? input.prompt : '';
      const autoLaunch = input.autoLaunch !== undefined ? Boolean(input.autoLaunch) : Boolean(prompt);
      const agentType =
        input.agentType === 'codex' || input.agentType === 'pi' ? input.agentType : 'claude-code';
      return {
        sessionId: '',
        cwd: typeof input.cwd === 'string' ? input.cwd.trim() : '',
        agentType,
        status: autoLaunch ? 'running' : 'idle',
        agentArgs: typeof input.agentArgs === 'string' ? input.agentArgs : '',
        inlinePrompt: prompt,
        promptFile: '',
      };
    }
    default:
      return typeof input.content === 'string' ? { content: input.content } : {};
  }
}

function defaultSizeForType(type: string): { width: number; height: number } {
  switch (type) {
    case 'frame':
      return { width: 640, height: 420 };
    case 'mindmap':
      return { width: 560, height: 380 };
    case 'terminal':
      return { width: 520, height: 340 };
    case 'agent':
      return { width: 560, height: 480 };
    case 'url':
    case 'iframe':
      return { width: 480, height: 360 };
    default:
      return { width: 360, height: 240 };
  }
}

function pickNextPosition(nodes: CanvasNodeRecord[]): { x: number; y: number } {
  if (nodes.length === 0) return { x: 120, y: 120 };
  let maxRight = -Infinity;
  let sumY = 0;
  for (const n of nodes) {
    const right = (typeof n.x === 'number' ? n.x : 0) + (typeof n.width === 'number' ? n.width : 320);
    if (right > maxRight) maxRight = right;
    sumY += typeof n.y === 'number' ? n.y : 0;
  }
  return {
    x: Math.round(maxRight + 60),
    y: Math.round(sumY / nodes.length),
  };
}

export async function summarizeCanvasForPrompt(
  storage: PulseStorage,
  workspaceId: string,
  allowedWorkspaceId?: string,
  federatedWorkspaces: FederatedWorkspaceRef[] = [],
): Promise<string> {
  try {
    const store = createCanvasCompatibilityStore(storage.canvas);
    if (workspaceId === GLOBAL_CHAT_SCOPE_ID) {
      const manifestWorkspaces = await readWorkspaceManifest(storage);
      const localList = allowedWorkspaceId
        ? (() => {
            const matched = manifestWorkspaces.filter((w) => w.id === allowedWorkspaceId);
            return matched.length > 0 ? matched : [{ id: allowedWorkspaceId, name: allowedWorkspaceId }];
          })()
        : manifestWorkspaces;

      const fedById = new Map(federatedWorkspaces.map((f) => [f.workspaceId, f]));
      const merged = new Map<string, { id: string; name: string; local: boolean; fed?: FederatedWorkspaceRef }>();
      for (const ws of localList) {
        const fed = fedById.get(ws.id);
        const name = fed?.workspaceName || (ws.name !== ws.id ? ws.name : ws.id);
        merged.set(ws.id, { id: ws.id, name, local: true, fed });
      }
      for (const fed of federatedWorkspaces) {
        if (!merged.has(fed.workspaceId)) {
          merged.set(fed.workspaceId, {
            id: fed.workspaceId,
            name: fed.workspaceName || fed.workspaceId,
            local: Boolean(fed.localAuthorized),
            fed,
          });
        }
      }

      const list = Array.from(merged.values());
      if (list.length === 0) {
        return 'Global Agent scope (all workspaces). No workspaces exist yet.';
      }
      const lines = await Promise.all(
        list.slice(0, 20).map(async (ws) => {
          if (ws.local) {
            const canvas = await store.readCanvas(ws.id).catch(() => null);
            const count = Array.isArray(canvas?.nodes) ? canvas.nodes.length : 0;
            return `- [${ws.id}] ${ws.name} (${count} nodes, local VPS)`;
          }
          const remoteDoc = ws.fed ? await readFederatedCanvasDoc(ws.fed) : null;
          const count = remoteDoc ? remoteDoc.nodes.length : null;
          const countLabel = count !== null ? `${count} nodes` : 'remote';
          return `- [${ws.id}] ${ws.name} (${countLabel}, federated VPS: ${ws.fed?.endpoint ?? 'remote'})`;
        }),
      );
      return `Global Agent scope across ${list.length} accessible workspace(s) (pass workspaceId to canvas_* tools or delegate_to_workspace):\n${lines.join('\n')}`;
    }
    const canvas = await store.readCanvas(workspaceId);
    if (!canvas) return 'Canvas workspace is currently empty.';
    const nodes = (Array.isArray(canvas.nodes) ? canvas.nodes : []) as CanvasNodeRecord[];
    const edges = (Array.isArray(canvas.edges) ? canvas.edges : []) as CanvasEdgeRecord[];
    if (nodes.length === 0) return 'Canvas workspace is currently empty.';
    const preview = nodes.slice(0, 24).map((n) => {
      const title = typeof n.title === 'string' && n.title.trim() ? n.title.trim() : '(untitled)';
      return `- [${n.id}] (${n.type}) ${title}`;
    });
    const more = nodes.length > 24 ? `\n... and ${nodes.length - 24} more nodes (use canvas_get_overview for full list).` : '';
    return `Canvas has ${nodes.length} nodes and ${edges.length} edges:\n${preview.join('\n')}${more}`;
  } catch {
    return 'Canvas overview unavailable.';
  }
}

export async function executeCanvasAgentTool(
  tool: CanvasAgentToolName,
  input: Record<string, unknown>,
  storage: PulseStorage,
  workspaceId: string,
  onMutation?: () => void,
  allowedWorkspaceId?: string,
  federatedWorkspaces: FederatedWorkspaceRef[] = [],
): Promise<unknown> {
  const store = createCanvasCompatibilityStore(storage.canvas);
  const fedById = new Map(federatedWorkspaces.map((f) => [f.workspaceId, f]));

  if (tool === 'canvas_list_workspaces') {
    const manifest = await readWorkspaceManifest(storage);
    const localList = allowedWorkspaceId
      ? (() => {
          const matched = manifest.filter((w) => w.id === allowedWorkspaceId);
          return matched.length > 0 ? matched : [{ id: allowedWorkspaceId, name: allowedWorkspaceId }];
        })()
      : workspaceId !== GLOBAL_CHAT_SCOPE_ID
        ? [{ id: workspaceId, name: workspaceId }]
        : manifest;
    const out = new Map<string, { id: string; name: string; source: 'local' | 'federated'; endpoint?: string }>();
    for (const ws of localList) {
      const fed = fedById.get(ws.id);
      out.set(ws.id, {
        id: ws.id,
        name: fed?.workspaceName || ws.name,
        source: 'local',
      });
    }
    if (workspaceId === GLOBAL_CHAT_SCOPE_ID) {
      for (const fed of federatedWorkspaces) {
        if (!out.has(fed.workspaceId)) {
          out.set(fed.workspaceId, {
            id: fed.workspaceId,
            name: fed.workspaceName || fed.workspaceId,
            source: fed.localAuthorized ? 'local' : 'federated',
            ...(fed.localAuthorized ? {} : { endpoint: fed.endpoint }),
          });
        }
      }
    }
    return { ok: true, workspaces: Array.from(out.values()) };
  }
  const requestedWs =
    workspaceId === GLOBAL_CHAT_SCOPE_ID && typeof input.workspaceId === 'string' && input.workspaceId.trim()
      ? input.workspaceId.trim()
      : workspaceId;

  const federatedTarget = fedById.get(requestedWs);
  const isLocallyAllowed =
    !allowedWorkspaceId || requestedWs === allowedWorkspaceId || Boolean(federatedTarget?.localAuthorized);
  const shouldUseFederated =
    Boolean(federatedTarget)
    && !federatedTarget?.localAuthorized
    && (!isLocallyAllowed || !(await store.readCanvas(requestedWs).catch(() => null)));
  if (shouldUseFederated && federatedTarget) {
    if (tool === 'canvas_get_overview') {
      const doc = await readFederatedCanvasDoc(federatedTarget, 5000);
      if (!doc) return { ok: false, error: `Failed to read federated workspace "${requestedWs}".` };
      return {
        ok: true,
        workspaceId: requestedWs,
        workspaceName: federatedTarget.workspaceName || requestedWs,
        nodeCount: doc.nodes.length,
        edgeCount: doc.edges.length,
        nodes: doc.nodes.map((n) => ({
          id: n.id,
          type: n.type,
          title: typeof n.title === 'string' ? n.title : '',
        })),
      };
    }
    if (tool === 'canvas_read_node') {
      const nodeId = typeof input.nodeId === 'string' ? input.nodeId.trim() : '';
      const doc = await readFederatedCanvasDoc(federatedTarget, 5000);
      const node = doc?.nodes.find((n) => n.id === nodeId);
      return node ? { ok: true, node } : { ok: false, error: `Node "${nodeId}" not found in "${requestedWs}".` };
    }
    return {
      ok: false,
      error: `Use delegate_to_workspace(workspaceId="${requestedWs}") to edit federated workspace "${federatedTarget.workspaceName || requestedWs}".`,
    };
  }
  if (!isLocallyAllowed) {
    return {
      ok: false,
      error: `Access denied: this token is scoped to workspace "${allowedWorkspaceId}".`,
    };
  }
  if (requestedWs === GLOBAL_CHAT_SCOPE_ID) {
    return {
      ok: false,
      error: 'In global scope, pass workspaceId (call canvas_list_workspaces first to see available workspace IDs).',
    };
  }
  const targetWorkspaceId = requestedWs;
  const existing = (await store.readCanvas(targetWorkspaceId)) ?? {
    version: 1,
    nodes: [],
    edges: [],
  };
  const nodes = (Array.isArray(existing.nodes) ? [...existing.nodes] : []) as CanvasNodeRecord[];
  const edges = (Array.isArray(existing.edges) ? [...existing.edges] : []) as CanvasEdgeRecord[];

  const broadcast: BroadcastPort | undefined = onMutation
    ? {
        broadcastUpdate: () => onMutation(),
        broadcastVisualStream: () => undefined,
      }
    : undefined;

  switch (tool) {
    case 'canvas_get_overview': {
      return {
        workspaceId,
        nodeCount: nodes.length,
        edgeCount: edges.length,
        nodes: nodes.slice(0, 120).map((n) => ({
          id: n.id,
          type: n.type,
          title: n.title ?? '',
          x: n.x,
          y: n.y,
          width: n.width,
          height: n.height,
          preview: typeof n.content === 'string' ? n.content.slice(0, 200) : undefined,
          url: typeof n.url === 'string' ? n.url : undefined,
        })),
        edges: edges.slice(0, 150).map((e) => ({
          id: e.id,
          fromNode: e.fromNode ?? (e.source as { nodeId?: string } | undefined)?.nodeId,
          toNode: e.toNode ?? (e.target as { nodeId?: string } | undefined)?.nodeId,
          ...(e.label ? { label: e.label } : {}),
        })),
      };
    }

    case 'canvas_read_node': {
      const nodeId = typeof input.nodeId === 'string' ? input.nodeId.trim() : '';
      if (!nodeId) throw new Error('nodeId is required');
      const found = nodes.find((n) => n.id === nodeId);
      if (!found) return { ok: false, error: `Node not found: ${nodeId}` };
      return { ok: true, node: found };
    }

    case 'canvas_create_agent_node': {
      const pos = pickNextPosition(nodes);
      const size = defaultSizeForType('agent');
      const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : 'Agent';
      const id = `node-${randomUUID().slice(0, 8)}`;
      const data = buildNodeData('agent', input, title);
      const node: CanvasNodeRecord = {
        id,
        type: 'agent',
        x: typeof input.x === 'number' ? input.x : pos.x,
        y: typeof input.y === 'number' ? input.y : pos.y,
        width: typeof input.width === 'number' ? input.width : size.width,
        height: typeof input.height === 'number' ? input.height : size.height,
        title,
        data,
      };
      nodes.push(node);
      await writeCanvasGuarded({
        storage,
        workspaceId: targetWorkspaceId,
        canvas: { ...existing, nodes, edges } as LegacyCanvas,
        changedNodeIds: [id],
        broadcast,
      });
      return { ok: true, node };
    }

    case 'canvas_create_node': {
      const rawType = typeof input.type === 'string' ? input.type.trim() : 'text';
      const allowed = ['text', 'frame', 'url', 'iframe', 'file', 'mindmap', 'terminal', 'image'];
      const type = allowed.includes(rawType) ? (rawType === 'url' ? 'iframe' : rawType) : 'text';
      const pos = pickNextPosition(nodes);
      const size = defaultSizeForType(type);
      const title = typeof input.title === 'string' ? input.title : '';
      const id = `node-${randomUUID().slice(0, 8)}`;
      const data = buildNodeData(type, input, title);
      const node: CanvasNodeRecord = {
        id,
        type,
        x: typeof input.x === 'number' ? input.x : pos.x,
        y: typeof input.y === 'number' ? input.y : pos.y,
        width: typeof input.width === 'number' ? input.width : size.width,
        height: typeof input.height === 'number' ? input.height : size.height,
        ...(title ? { title } : {}),
        ...(typeof input.content === 'string' ? { content: input.content } : {}),
        ...(typeof input.url === 'string' ? { url: input.url } : {}),
        ...(typeof input.filePath === 'string' ? { filePath: input.filePath } : {}),
        ...(typeof input.color === 'string' ? { color: input.color } : {}),
        ...(Object.keys(data).length > 0 ? { data } : {}),
      };
      nodes.push(node);

      let createdEdge: CanvasEdgeRecord | undefined;
      if (typeof input.connectFromNodeId === 'string' && input.connectFromNodeId.trim()) {
        const fromId = input.connectFromNodeId.trim();
        if (nodes.some((n) => n.id === fromId)) {
          createdEdge = {
            id: `edge-${randomUUID().slice(0, 8)}`,
            source: { kind: 'node', nodeId: fromId },
            target: { kind: 'node', nodeId: id },
            fromNode: fromId,
            toNode: id,
            ...(typeof input.edgeLabel === 'string' && input.edgeLabel.trim()
              ? { label: input.edgeLabel.trim() }
              : {}),
          };
          edges.push(createdEdge);
        }
      }

      await writeCanvasGuarded({
        storage,
        workspaceId: targetWorkspaceId,
        canvas: { ...existing, nodes, edges } as LegacyCanvas,
        changedNodeIds: [id],
        broadcast,
      });
      return { ok: true, node, ...(createdEdge ? { edge: createdEdge } : {}) };
    }

    case 'canvas_update_node': {
      const nodeId = typeof input.nodeId === 'string' ? input.nodeId.trim() : '';
      if (!nodeId) throw new Error('nodeId is required');
      const idx = nodes.findIndex((n) => n.id === nodeId);
      if (idx < 0) return { ok: false, error: `Node not found: ${nodeId}` };
      const next = { ...nodes[idx] };
      if (typeof input.title === 'string') next.title = input.title;
      if (typeof input.content === 'string') {
        next.content = input.content;
        if (next.data && typeof next.data === 'object' && !Array.isArray(next.data)) {
          next.data = { ...(next.data as Record<string, unknown>), content: input.content };
        }
      }
      if (typeof input.color === 'string') next.color = input.color;
      if (typeof input.x === 'number') next.x = input.x;
      if (typeof input.y === 'number') next.y = input.y;
      if (typeof input.width === 'number') next.width = input.width;
      if (typeof input.height === 'number') next.height = input.height;
      nodes[idx] = next;
      await writeCanvasGuarded({
        storage,
        workspaceId: targetWorkspaceId,
        canvas: { ...existing, nodes, edges } as LegacyCanvas,
        changedNodeIds: [nodeId],
        broadcast,
      });
      return { ok: true, node: next };
    }

    case 'canvas_delete_node': {
      const nodeId = typeof input.nodeId === 'string' ? input.nodeId.trim() : '';
      if (!nodeId) throw new Error('nodeId is required');
      const nextNodes = nodes.filter((n) => n.id !== nodeId);
      if (nextNodes.length === nodes.length) {
        return { ok: false, error: `Node not found: ${nodeId}` };
      }
      const nextEdges = edges.filter((e) => !edgeConnectsNode(e, nodeId));
      await writeCanvasGuarded({
        storage,
        workspaceId: targetWorkspaceId,
        canvas: { ...existing, nodes: nextNodes, edges: nextEdges } as LegacyCanvas,
        changedNodeIds: [nodeId],
        allowEmpty: nextNodes.length === 0,
        broadcast,
      });
      return { ok: true, deletedNodeId: nodeId };
    }

    case 'canvas_create_edge': {
      const fromNode = typeof input.fromNode === 'string' ? input.fromNode.trim() : '';
      const toNode = typeof input.toNode === 'string' ? input.toNode.trim() : '';
      if (!fromNode || !toNode) throw new Error('fromNode and toNode are required');
      if (!nodes.some((n) => n.id === fromNode) || !nodes.some((n) => n.id === toNode)) {
        return { ok: false, error: 'Both fromNode and toNode must exist on the canvas' };
      }
      const edge: CanvasEdgeRecord = {
        id: `edge-${randomUUID().slice(0, 8)}`,
        source: { kind: 'node', nodeId: fromNode },
        target: { kind: 'node', nodeId: toNode },
        fromNode,
        toNode,
        ...(typeof input.label === 'string' && input.label.trim() ? { label: input.label.trim() } : {}),
      };
      edges.push(edge);
      await writeCanvasGuarded({
        storage,
        workspaceId: targetWorkspaceId,
        canvas: { ...existing, nodes, edges } as LegacyCanvas,
        changedNodeIds: [fromNode, toNode],
        broadcast,
      });
      return { ok: true, edge };
    }

    case 'canvas_delete_edge': {
      const edgeId = typeof input.edgeId === 'string' ? input.edgeId.trim() : '';
      if (!edgeId) throw new Error('edgeId is required');
      const nextEdges = edges.filter((e) => e.id !== edgeId);
      if (nextEdges.length === edges.length) {
        return { ok: false, error: `Edge not found: ${edgeId}` };
      }
      await writeCanvasGuarded({
        storage,
        workspaceId: targetWorkspaceId,
        canvas: { ...existing, nodes, edges: nextEdges } as LegacyCanvas,
        broadcast,
      });
      return { ok: true, deletedEdgeId: edgeId };
    }

    case 'canvas_arrange_nodes': {
      const targetIds = Array.isArray(input.nodeIds)
        ? new Set(input.nodeIds.filter((id): id is string => typeof id === 'string' && Boolean(id.trim())))
        : null;
      const targets = nodes.filter((n) => (targetIds ? targetIds.has(n.id) : n.type !== 'frame'));
      if (targets.length === 0) return { ok: true, arranged: 0 };
      const layout = input.layout === 'row' || input.layout === 'column' ? input.layout : 'grid';
      const gap = typeof input.gap === 'number' && input.gap >= 0 ? input.gap : 40;
      const originX = Math.min(...targets.map((n) => (typeof n.x === 'number' ? n.x : 120)));
      const originY = Math.min(...targets.map((n) => (typeof n.y === 'number' ? n.y : 120)));
      const cols = layout === 'row' ? targets.length : layout === 'column' ? 1 : Math.ceil(Math.sqrt(targets.length));
      const colWidths = new Array<number>(cols).fill(0);
      const rowHeights = new Array<number>(Math.ceil(targets.length / cols)).fill(0);
      targets.forEach((n, idx) => {
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        colWidths[col] = Math.max(colWidths[col], typeof n.width === 'number' ? n.width : 360);
        rowHeights[row] = Math.max(rowHeights[row], typeof n.height === 'number' ? n.height : 240);
      });
      targets.forEach((n, idx) => {
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        let x = originX;
        for (let c = 0; c < col; c++) x += colWidths[c] + gap;
        let y = originY;
        for (let r = 0; r < row; r++) y += rowHeights[r] + gap;
        n.x = Math.round(x);
        n.y = Math.round(y);
      });
      await writeCanvasGuarded({
        storage,
        workspaceId: targetWorkspaceId,
        canvas: { ...existing, nodes, edges } as LegacyCanvas,
        changedNodeIds: targets.map((n) => n.id),
        broadcast,
      });
      return { ok: true, arranged: targets.length, layout };
    }
  }
}
