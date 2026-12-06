/**
 * Agent role library — Desktop Main adapter over `@pulse-coder/canvas-agent-tools/agent-roles`.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { createAgentRolesStore } from '@pulse-coder/canvas-agent-tools/agent-roles';
import type {
  AgentRoleDefinition,
  AgentRoleLibrarySettings,
  AgentRoleSaveInput,
} from '../../../shared/agent-roles';

const store = createAgentRolesStore({
  getFilePath: () => {
    const envPath = process.env.PULSE_CANVAS_AGENT_ROLES?.trim();
    return envPath || join(homedir(), '.pulse-coder', 'canvas', 'roles.json');
  },
});

export async function listAgentRoles(): Promise<AgentRoleDefinition[]> {
  return store.list();
}

export async function getAgentRole(id: string): Promise<AgentRoleDefinition | null> {
  return store.get(id);
}

export async function saveAgentRole(input: AgentRoleSaveInput): Promise<AgentRoleDefinition> {
  return store.save(input);
}

export async function deleteAgentRole(id: string): Promise<boolean> {
  return store.delete(id);
}

export async function getAgentRoleSettings(): Promise<AgentRoleLibrarySettings> {
  return store.getSettings();
}

export async function saveAgentRoleSettings(input: unknown): Promise<AgentRoleLibrarySettings> {
  return store.saveSettings(input);
}
