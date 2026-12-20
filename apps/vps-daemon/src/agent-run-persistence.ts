import type { JsonObject, PulseStorage } from '@pulse-coder/storage';

export const DURABLE_AGENT_RUNS_KEY = '__pulse_agent_runs';
export const DURABLE_AGENT_RUNS_SCOPE = '__pulse_agent_runs__';

export interface DurableAgentRunRecord {
  runId: string;
  workspaceId: string;
  sessionId: string;
  clientId: string;
  senderName: string;
  prompt: string;
  createdAt: number;
  request: Record<string, unknown>;
}

function recordsFrom(metadata: unknown): DurableAgentRunRecord[] {
  const raw =
    metadata && typeof metadata === 'object' && !Array.isArray(metadata)
      ? (metadata as Record<string, unknown>)[DURABLE_AGENT_RUNS_KEY]
      : undefined;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is DurableAgentRunRecord =>
    Boolean(
      item &&
        typeof item === 'object' &&
        typeof (item as DurableAgentRunRecord).runId === 'string' &&
        typeof (item as DurableAgentRunRecord).workspaceId === 'string' &&
        typeof (item as DurableAgentRunRecord).sessionId === 'string' &&
        typeof (item as DurableAgentRunRecord).prompt === 'string' &&
        (item as DurableAgentRunRecord).request &&
        typeof (item as DurableAgentRunRecord).request === 'object',
    ),
  );
}

export async function persistAgentRun(
  storage: PulseStorage,
  record: DurableAgentRunRecord,
): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const scope = await storage.conversationScopes.read(DURABLE_AGENT_RUNS_SCOPE);
    const current = await storage.conversations.read(DURABLE_AGENT_RUNS_SCOPE, record.runId);
    const nextMetadata = JSON.parse(
      JSON.stringify({
        [DURABLE_AGENT_RUNS_KEY]: [record],
      }),
    ) as JsonObject;
    try {
      await storage.conversationScopes.commit({
        scopeId: DURABLE_AGENT_RUNS_SCOPE,
        expectedRevision: scope?.revision ?? null,
        expectedGeneration: scope?.generation,
        conversations: [
          {
            sessionId: record.runId,
            expectedRevision: current?.revision ?? null,
            metadata: nextMetadata,
          },
        ],
      });
      return;
    } catch (error) {
      if ((error as { code?: string })?.code !== 'revision_conflict' || attempt === 3) throw error;
    }
  }
}

export async function removePersistedAgentRun(
  storage: PulseStorage,
  record: Pick<DurableAgentRunRecord, 'runId'>,
): Promise<void> {
  const current = await storage.conversations.read(DURABLE_AGENT_RUNS_SCOPE, record.runId);
  if (current)
    await storage.conversations.remove(DURABLE_AGENT_RUNS_SCOPE, record.runId, current.revision);
}

export async function loadPersistedAgentRuns(
  storage: PulseStorage,
): Promise<DurableAgentRunRecord[]> {
  const out: DurableAgentRunRecord[] = [];
  let cursor: string | undefined;
  do {
    const page = await storage.conversations.list(DURABLE_AGENT_RUNS_SCOPE, { cursor, limit: 500 });
    for (const item of page.items) out.push(...recordsFrom(item.metadata));
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return out;
}
