import { randomUUID } from 'node:crypto';
import type { RemoteNodeRecord } from './nodes-registry.js';

export interface DelegationRequest {
  workspaceId: string;
  task: string;
  nodeId?: string;
  sessionId?: string;
}

export interface DelegationResult {
  ok: boolean;
  nodeId: string;
  workspaceId: string;
  sessionId: string;
  reused: boolean;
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
  input: { workspaceId: string; sessionId: string; task: string; reused: boolean; signal: AbortSignal },
): Promise<DelegationResult> {
  try {
    const res = await fetch(`${node.endpoint}/v1/agent/chat`, {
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
      signal: input.signal,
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
          const payload = JSON.parse(raw) as { delta?: string; text?: string; error?: string; message?: string };
          if (eventName === 'text_delta' && typeof payload.delta === 'string') {
            collectedText += payload.delta;
          } else if (eventName === 'delta' && typeof payload.text === 'string') {
            collectedText += payload.text;
          } else if (eventName === 'complete' && typeof payload.text === 'string') {
            finalSummary = payload.text;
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
