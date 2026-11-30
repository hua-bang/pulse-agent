import { randomUUID } from 'node:crypto';
import type { RemoteNodeRecord } from './nodes-registry.js';

export interface DelegationRequest {
  workspaceId: string;
  task: string;
  nodeId?: string;
  sessionId?: string;
  /** When true, waits for worker completion and returns its reply. Defaults to false (async background dispatch). */
  wait?: boolean;
}

export interface DelegationResult {
  ok: boolean;
  nodeId: string;
  workspaceId: string;
  sessionId: string;
  reused: boolean;
  dispatched?: boolean;
  summary?: string;
  error?: string;
}

/**
 * Tracks `(globalSessionId -> targetKey -> workerSessionId)` so follow-up
 * delegations in the same global conversation reuse the existing worker
 * session instead of creating fragmented sessions in the workspace list.
 */
export class DelegationSessionMap {
  private readonly map = new Map<string, Map<string, string>>();

  resolve(
    globalSessionId: string,
    nodeId: string,
    workspaceId: string,
    explicitSessionId?: string,
  ): { sessionId: string; reused: boolean } {
    if (explicitSessionId?.trim()) {
      return { sessionId: explicitSessionId.trim(), reused: true };
    }
    const key = `${nodeId}:${workspaceId}`;
    let inner = this.map.get(globalSessionId);
    if (!inner) {
      inner = new Map<string, string>();
      this.map.set(globalSessionId, inner);
    }
    const existing = inner.get(key);
    if (existing) {
      return { sessionId: existing, reused: true };
    }
    const minted = `worker-${randomUUID().slice(0, 10)}`;
    inner.set(key, minted);
    return { sessionId: minted, reused: false };
  }
}

/** Forward a delegated task to a remote VPS node's `/v1/agent/chat` SSE endpoint. */
export async function runRemoteDelegation(
  node: RemoteNodeRecord,
  input: { workspaceId: string; sessionId: string; task: string; reused: boolean; wait?: boolean; signal?: AbortSignal },
): Promise<DelegationResult> {
  const wait = input.wait === true;
  try {
    const res = await fetch(`${node.endpoint.replace(/\/+$/, '')}/v1/agent/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${node.token}`,
      },
      body: JSON.stringify({
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        message: input.task,
        senderName: '全局派发',
      }),
      ...(wait && input.signal ? { signal: input.signal } : {}),
    });
    if (!res.ok || !res.body) {
      return {
        ok: false,
        nodeId: node.id,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        reused: input.reused,
        error: `Remote node returned HTTP ${res.status}`,
      };
    }

    if (!wait) {
      void res.body.cancel().catch(() => undefined);
      return {
        ok: true,
        dispatched: true,
        nodeId: node.id,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        reused: input.reused,
        summary: `Dispatched asynchronously to worker session ${input.sessionId}.`,
      };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let eventName = '';
    let collectedText = '';
    let finalSummary = '';
    let errorMsg = '';

    const processLine = (line: string) => {
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        const raw = line.slice(5).trim();
        if (!raw) return;
        try {
          const payload = JSON.parse(raw) as {
            delta?: string;
            response?: string;
            text?: string;
            error?: string;
            message?: string;
          };
          if (eventName === 'text_delta' && typeof payload.delta === 'string') {
            collectedText += payload.delta;
          } else if (eventName === 'delta' && typeof payload.text === 'string') {
            collectedText += payload.text;
          } else if (eventName === 'complete') {
            if (typeof payload.response === 'string' && payload.response.trim()) finalSummary = payload.response;
            else if (typeof payload.text === 'string' && payload.text.trim()) finalSummary = payload.text;
          } else if (eventName === 'error') {
            errorMsg = payload.error || payload.message || 'Remote worker failed';
          }
        } catch {
          // Ignore malformed SSE chunks
        }
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) processLine(line);
    }
    if (buffer) processLine(buffer);

    if (errorMsg) {
      return {
        ok: false,
        nodeId: node.id,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        reused: input.reused,
        error: errorMsg,
      };
    }
    return {
      ok: true,
      nodeId: node.id,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      reused: input.reused,
      summary: (finalSummary || collectedText).trim() || '(Worker completed without text output)',
    };
  } catch (err) {
    return {
      ok: false,
      nodeId: node.id,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      reused: input.reused,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface FederatedWorkspaceRef {
  workspaceId: string;
  workspaceName?: string;
  endpoint: string;
  token: string;
  /** True when the token authenticates against this VPS daemon itself (avoids HTTP hairpin). */
  localAuthorized?: boolean;
}

const MAX_FEDERATED_WORKSPACES = 32;

export function sanitizeFederatedWorkspaces(raw: unknown): FederatedWorkspaceRef[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: FederatedWorkspaceRef[] = [];
  for (const item of raw) {
    if (out.length >= MAX_FEDERATED_WORKSPACES) break;
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const workspaceId = typeof rec.workspaceId === 'string' ? rec.workspaceId.trim() : '';
    const endpoint = typeof rec.endpoint === 'string' ? rec.endpoint.trim().replace(/\/+$/, '') : '';
    const token = typeof rec.token === 'string' ? rec.token.trim() : '';
    const workspaceName = typeof rec.workspaceName === 'string' && rec.workspaceName.trim()
      ? rec.workspaceName.trim().slice(0, 120)
      : undefined;
    if (!workspaceId || !endpoint || !token || seen.has(workspaceId)) continue;
    if (!/^https?:\/\//i.test(endpoint)) continue;
    seen.add(workspaceId);
    out.push({ workspaceId, ...(workspaceName ? { workspaceName } : {}), endpoint, token });
  }
  return out;
}

function toRecordList(raw: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'));
  }
  if (raw && typeof raw === 'object') {
    return Object.values(raw as Record<string, unknown>).filter(
      (item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'),
    );
  }
  return [];
}

export async function readFederatedCanvasDoc(
  fed: FederatedWorkspaceRef,
  timeoutMs = 5000,
): Promise<{ nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>> } | null> {
  try {
    const res = await fetch(`${fed.endpoint}/v1/storage/rpc`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${fed.token}`,
      },
      body: JSON.stringify({ method: 'canvas.read', args: [fed.workspaceId] }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      ok?: boolean;
      result?: { nodes?: unknown; edges?: unknown; data?: { nodes?: unknown; edges?: unknown } } | null;
    };
    if (!json.ok || !json.result) return null;
    const doc = json.result.data ?? json.result;
    return {
      nodes: toRecordList(doc.nodes),
      edges: toRecordList(doc.edges),
    };
  } catch {
    return null;
  }
}
