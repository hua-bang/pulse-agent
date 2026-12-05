import {
  unavailableCapabilityPort,
  type AgentCapabilityCallResult,
  type AgentCapabilityPort,
} from '@pulse-coder/canvas-agent-tools';
import type { CanvasToolExecutionContext } from './tools/types';

export type { AgentCapabilityCallResult, AgentCapabilityPort };

let capabilityPort: AgentCapabilityPort = unavailableCapabilityPort;

export function setAgentCapabilityPort(port: AgentCapabilityPort): void {
  capabilityPort = port;
}

export function getAgentCapabilityPort(): AgentCapabilityPort {
  return capabilityPort;
}

export async function executeCapabilityAsCanvasTool(
  name: string,
  workspaceId: string,
  input: unknown,
  toolContext?: CanvasToolExecutionContext,
): Promise<string> {
  const result = await capabilityPort.call(name, input, {
    workspaceId,
    actor: { kind: 'canvas-agent' },
    abortSignal: toolContext?.abortSignal,
  });
  if (!result.ok) return JSON.stringify({ ok: false, error: result.error.message });
  const value = result.value && typeof result.value === 'object'
    ? result.value as Record<string, unknown>
    : { value: result.value };
  return JSON.stringify({ ok: true, ...value });
}
