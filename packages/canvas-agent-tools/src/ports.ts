import type { PulseStorage } from '@pulse-coder/storage';

export type AgentCapabilityCallResult =
  | { ok: true; value: unknown }
  | { ok: false; error: { code: string; message: string; details?: unknown } };

export interface AgentCapabilityPort {
  call: (
    name: string,
    input: unknown,
    context: {
      workspaceId: string;
      actor: { kind: 'canvas-agent' };
      abortSignal?: AbortSignal;
    },
  ) => Promise<AgentCapabilityCallResult>;
}

export const unavailableCapabilityPort: AgentCapabilityPort = {
  call: async (name) => ({
    ok: false,
    error: {
      code: 'capability_unavailable',
      message: `Desktop capability "${name}" is unavailable (no connected Mac/Desktop client for this workspace).`,
    },
  }),
};

export interface BroadcastVisualStreamPayload {
  workspaceId: string;
  toolCallId: string;
  content: string;
  done?: boolean;
}

export interface BroadcastPort {
  broadcastUpdate: (workspaceId: string, nodeIds: string[]) => void;
  broadcastVisualStream?: (payload: BroadcastVisualStreamPayload) => void;
}

export const noopBroadcastPort: BroadcastPort = {
  broadcastUpdate: () => {},
  broadcastVisualStream: () => {},
};

export interface AskUserRequest {
  id: string;
  question: string;
  context?: string;
  kind?: 'clarification' | 'approval';
  defaultAnswer?: string;
  timeout?: number;
}

export interface AskUserPort {
  ask: (request: AskUserRequest) => Promise<string>;
}

export interface CanvasToolPorts {
  storage: PulseStorage;
  broadcast?: BroadcastPort;
  capability?: AgentCapabilityPort;
  askUser?: AskUserPort;
}
