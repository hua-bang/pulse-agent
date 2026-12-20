import { describe, expect, it } from 'vitest';
import {
  DURABLE_AGENT_RUNS_KEY,
  loadPersistedAgentRuns,
  persistAgentRun,
  removePersistedAgentRun,
  type DurableAgentRunRecord,
} from './agent-run-persistence.js';

function fakeStorage() {
  const records = new Map<
    string,
    { revision: number; generation: string; metadata: Record<string, unknown> }
  >();
  return {
    records,
    conversationScopes: {
      read: async () => {
        const hasRecords = [...records.keys()].some((key) =>
          key.startsWith('__pulse_agent_runs__:'),
        );
        return hasRecords
          ? {
              scopeId: '__pulse_agent_runs__',
              currentSessionId: null,
              revision: 1,
              generation: 'g',
            }
          : null;
      },
      list: async () => ({
        items: [...new Set([...records.keys()].map((key) => key.split(':')[0]))].map((scopeId) => ({
          scopeId,
          currentSessionId: null,
          revision: 1,
          generation: 'g',
        })),
      }),
      commit: async (input: any) => {
        for (const conversation of input.conversations ?? []) {
          records.set(`${input.scopeId}:${conversation.sessionId}`, {
            revision: 1,
            generation: 'g',
            metadata: conversation.metadata,
          });
        }
        return { revision: 1, generation: 'g', changeCursor: 'c' };
      },
    },
    conversations: {
      read: async (scopeId: string, sessionId: string) => {
        const item = records.get(`${scopeId}:${sessionId}`);
        return item
          ? {
              generation: item.generation,
              scopeId,
              sessionId,
              revision: item.revision,
              metadata: item.metadata,
              messages: [],
            }
          : null;
      },
      list: async (scopeId: string) => ({
        items: [...records.entries()]
          .filter(([key]) => key.startsWith(`${scopeId}:`))
          .map(([key, item]) => ({
            generation: item.generation,
            scopeId,
            sessionId: key.slice(scopeId.length + 1),
            revision: item.revision,
            metadata: item.metadata,
          })),
      }),
      remove: async (scopeId: string, sessionId: string) => {
        records.delete(`${scopeId}:${sessionId}`);
        return { revision: 1, generation: 'g', changeCursor: 'c' };
      },
      commit: async (input: {
        scopeId: string;
        sessionId: string;
        expectedRevision: number | null;
        metadata: Record<string, unknown>;
      }) => {
        const key = `${input.scopeId}:${input.sessionId}`;
        const current = records.get(key);
        if ((current?.revision ?? null) !== input.expectedRevision) {
          const error = Object.assign(new Error('revision conflict'), {
            code: 'revision_conflict',
          });
          throw error;
        }
        records.set(key, {
          revision: (current?.revision ?? 0) + 1,
          generation: current?.generation ?? 'g',
          metadata: input.metadata,
        });
        return {
          revision: (current?.revision ?? 0) + 1,
          generation: current?.generation ?? 'g',
          changeCursor: 'c',
        };
      },
    },
  } as never;
}

const run: DurableAgentRunRecord = {
  runId: 'run-1',
  workspaceId: 'ws',
  sessionId: 's',
  clientId: 'admin:c',
  senderName: 'Owner',
  prompt: 'hello',
  createdAt: 1,
  request: { requestContext: { expectedConversationSessionId: 's' } },
};

describe('durable AgentRun journal', () => {
  it('persists, reloads, and removes a run through conversation metadata', async () => {
    const storage = fakeStorage() as any;
    await persistAgentRun(storage, run);
    expect(
      storage.records.get('__pulse_agent_runs__:run-1')?.metadata[DURABLE_AGENT_RUNS_KEY],
    ).toEqual([run]);
    await expect(loadPersistedAgentRuns(storage)).resolves.toEqual([run]);
    await removePersistedAgentRun(storage, run);
    await expect(loadPersistedAgentRuns(storage)).resolves.toEqual([]);
  });
});
