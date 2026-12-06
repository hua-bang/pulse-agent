import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import type { AuthPrincipal } from './shares.js';

export interface RemoteNodeRecord {
  id: string;
  name: string;
  role?: string;
  endpoint: string;
  token: string;
  createdAt: string;
}

export interface RemoteNodeStatus {
  id: string;
  name: string;
  role?: string;
  endpoint: string;
  online: boolean;
  workspaces: Array<{ id: string; name: string }>;
  error?: string;
}

function registryPath(dataDir: string): string {
  return join(dataDir, 'nodes.json');
}

function normalizeEndpoint(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

export function readNodeRegistry(dataDir: string): RemoteNodeRecord[] {
  const file = registryPath(dataDir);
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { nodes?: unknown };
    if (!Array.isArray(parsed?.nodes)) return [];
    return parsed.nodes.filter(
      (n): n is RemoteNodeRecord =>
        Boolean(
          n &&
            typeof n === 'object' &&
            typeof (n as RemoteNodeRecord).id === 'string' &&
            typeof (n as RemoteNodeRecord).name === 'string' &&
            typeof (n as RemoteNodeRecord).endpoint === 'string' &&
            typeof (n as RemoteNodeRecord).token === 'string',
        ),
    );
  } catch {
    return [];
  }
}

function writeNodeRegistry(dataDir: string, nodes: RemoteNodeRecord[]): void {
  const file = registryPath(dataDir);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ version: 1, nodes }, null, 2) + '\n', { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // Best-effort permission hardening
  }
}

export function upsertNode(
  dataDir: string,
  input: { id?: string; name: string; role?: string; endpoint: string; token: string },
): RemoteNodeRecord {
  const nodes = readNodeRegistry(dataDir);
  const id = input.id?.trim() || `vps-${randomUUID().slice(0, 8)}`;
  const endpoint = normalizeEndpoint(input.endpoint);
  const record: RemoteNodeRecord = {
    id,
    name: input.name.trim(),
    ...(input.role?.trim() ? { role: input.role.trim() } : {}),
    endpoint,
    token: input.token.trim(),
    createdAt: new Date().toISOString(),
  };
  const idx = nodes.findIndex((n) => n.id === id);
  if (idx >= 0) nodes[idx] = record;
  else nodes.push(record);
  writeNodeRegistry(dataDir, nodes);
  return record;
}

export function deleteNode(dataDir: string, id: string): boolean {
  const nodes = readNodeRegistry(dataDir);
  const next = nodes.filter((n) => n.id !== id);
  if (next.length === nodes.length) return false;
  writeNodeRegistry(dataDir, next);
  return true;
}

async function probeSingleNode(node: RemoteNodeRecord): Promise<RemoteNodeStatus> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2500);
  try {
    const health = await fetch(`${node.endpoint}/health`, { signal: ctrl.signal });
    if (!health.ok) {
      return { id: node.id, name: node.name, role: node.role, endpoint: node.endpoint, online: false, workspaces: [], error: `HTTP ${health.status}` };
    }
    const rpcRes = await fetch(`${node.endpoint}/v1/storage/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${node.token}` },
      body: JSON.stringify({ method: 'canvas.readDocument', args: ['__workspaces__'] }),
      signal: ctrl.signal,
    });
    let workspaces: Array<{ id: string; name: string }> = [];
    if (rpcRes.ok) {
      const json = (await rpcRes.json()) as { result?: { workspaces?: Array<{ id?: string; name?: string }> } };
      if (Array.isArray(json.result?.workspaces)) {
        workspaces = json.result.workspaces
          .filter((w): w is { id: string; name?: string } => typeof w?.id === 'string' && w.id.length > 0)
          .map((w) => ({ id: w.id, name: w.name?.trim() || w.id }));
      }
    }
    return { id: node.id, name: node.name, role: node.role, endpoint: node.endpoint, online: true, workspaces };
  } catch (err) {
    return {
      id: node.id,
      name: node.name,
      role: node.role,
      endpoint: node.endpoint,
      online: false,
      workspaces: [],
      error: err instanceof Error ? err.message : 'unreachable',
    };
  } finally {
    clearTimeout(timer);
  }
}

const TOPOLOGY_CACHE_TTL_MS = 30_000;
const topologyCache = new Map<string, { expiresAt: number; value: RemoteNodeStatus[] }>();

export async function probeNodesTopology(dataDir: string, options?: { fresh?: boolean }): Promise<RemoteNodeStatus[]> {
  const nodes = readNodeRegistry(dataDir);
  if (nodes.length === 0) {
    topologyCache.delete(dataDir);
    return [];
  }
  const now = Date.now();
  const cached = topologyCache.get(dataDir);
  if (!options?.fresh && cached && cached.expiresAt > now && cached.value.length === nodes.length) {
    return cached.value;
  }
  const value = await Promise.all(nodes.map(probeSingleNode));
  topologyCache.set(dataDir, { expiresAt: Date.now() + TOPOLOGY_CACHE_TTL_MS, value });
  return value;
}

export function formatNodesTopologyForPrompt(nodes: RemoteNodeStatus[]): string {
  if (nodes.length === 0) return '';
  const lines = nodes.map((n) => {
    const roleTag = n.role ? ` (${n.role})` : '';
    if (!n.online) return `- [${n.id}] ${n.name}${roleTag}: OFFLINE`;
    const wsList = n.workspaces.length > 0 ? n.workspaces.map((w) => `${w.id}(${w.name})`).join(', ') : 'none';
    return `- [${n.id}] ${n.name}${roleTag}: ONLINE · workspaces: ${wsList}`;
  });
  return `Registered remote VPS nodes (pass nodeId to delegate_to_workspace):\n${lines.join('\n')}`;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return (raw ? JSON.parse(raw) : {}) as T;
}

export async function handleNodesRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  principal: AuthPrincipal,
  dataDir: string,
): Promise<boolean> {
  if (url.pathname !== '/v1/nodes' && !url.pathname.startsWith('/v1/nodes/')) return false;
  if (principal.kind !== 'admin') {
    sendJson(res, 403, { ok: false, code: 'forbidden', message: 'admin token required for node registry' });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/v1/nodes') {
    const probe = url.searchParams.get('probe') !== '0';
    if (probe) {
      const nodes = await probeNodesTopology(dataDir);
      sendJson(res, 200, { ok: true, nodes });
    } else {
      const nodes = readNodeRegistry(dataDir).map(({ token: _t, ...rest }) => rest);
      sendJson(res, 200, { ok: true, nodes });
    }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/v1/nodes') {
    try {
      const body = await readJsonBody<{ id?: string; name?: string; role?: string; endpoint?: string; token?: string }>(req);
      if (!body.name?.trim() || !body.endpoint?.trim() || !body.token?.trim()) {
        sendJson(res, 400, { ok: false, code: 'invalid_argument', message: 'name, endpoint, and token are required' });
        return true;
      }
      const saved = upsertNode(dataDir, {
        id: body.id,
        name: body.name,
        role: body.role,
        endpoint: body.endpoint,
        token: body.token,
      });
      const { token: _t, ...safe } = saved;
      sendJson(res, 200, { ok: true, node: safe });
    } catch (err) {
      sendJson(res, 400, { ok: false, code: 'invalid_json', message: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }
  if (req.method === 'DELETE' && url.pathname.startsWith('/v1/nodes/')) {
    const id = decodeURIComponent(url.pathname.slice('/v1/nodes/'.length));
    const removed = deleteNode(dataDir, id);
    sendJson(res, removed ? 200 : 404, removed ? { ok: true, id } : { ok: false, code: 'not_found', message: `Node not found: ${id}` });
    return true;
  }
  return false;
}
