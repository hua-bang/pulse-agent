import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';

export type AgentRoleExternalFamily = 'claude-code' | 'codex';

export const AGENT_ROLE_EXTERNAL_FAMILIES: readonly AgentRoleExternalFamily[] = [
  'claude-code',
  'codex',
];

export interface AgentRoleExternalDriver {
  family: AgentRoleExternalFamily;
  cwd?: string;
}

export interface AgentRoleDefinition {
  id: string;
  name: string;
  color: string;
  prompt: string;
  external?: AgentRoleExternalDriver;
  createdAt: number;
  updatedAt: number;
}

export interface AgentRoleSaveInput {
  id?: string;
  name: string;
  color?: string;
  prompt: string;
  external?: AgentRoleExternalDriver | null;
}

export interface AgentRoleLibrarySettings {
  allowRoleHandoff: boolean;
}

export const AGENT_ROLE_NAME_MAX_LENGTH = 20;
export const AGENT_ROLE_PROMPT_MAX_LENGTH = 4000;

export const AGENT_ROLE_COLORS = [
  '#d9730d',
  '#2383e2',
  '#0f7b6c',
  '#a594e0',
  '#c14b42',
  '#b08800',
] as const;

export const isValidAgentRoleColor = (value: string): boolean => /^#[0-9a-fA-F]{6}$/.test(value);

export const sanitizeAgentRoleName = (value: string): string =>
  value.replace(/[[\]|@\n\r]/g, '').trim().slice(0, AGENT_ROLE_NAME_MAX_LENGTH);

export const normalizeAgentRoleExternal = (
  value: unknown,
): AgentRoleExternalDriver | undefined => {
  const raw = value as Partial<AgentRoleExternalDriver> | null | undefined;
  if (!raw || typeof raw !== 'object') return undefined;
  const family = AGENT_ROLE_EXTERNAL_FAMILIES.includes(raw.family as AgentRoleExternalFamily)
    ? (raw.family as AgentRoleExternalFamily)
    : undefined;
  if (!family) return undefined;
  const cwd = typeof raw.cwd === 'string' ? raw.cwd.trim() : '';
  return cwd ? { family, cwd } : { family };
};

export const normalizeAgentRoleSettings = (value: unknown): AgentRoleLibrarySettings => ({
  allowRoleHandoff:
    (value as Partial<AgentRoleLibrarySettings> | null | undefined)?.allowRoleHandoff === true,
});

interface AgentRoleLibrary {
  roles: AgentRoleDefinition[];
  settings: AgentRoleLibrarySettings;
}

function normalizeRole(value: unknown): AgentRoleDefinition | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<AgentRoleDefinition>;
  if (typeof raw.id !== 'string' || !raw.id.trim()) return null;
  const name = sanitizeAgentRoleName(typeof raw.name === 'string' ? raw.name : '');
  if (!name) return null;
  const external = normalizeAgentRoleExternal(raw.external);
  return {
    id: raw.id.trim(),
    name,
    color:
      typeof raw.color === 'string' && isValidAgentRoleColor(raw.color)
        ? raw.color.toLowerCase()
        : AGENT_ROLE_COLORS[0],
    prompt:
      typeof raw.prompt === 'string' ? raw.prompt.trim().slice(0, AGENT_ROLE_PROMPT_MAX_LENGTH) : '',
    ...(external ? { external } : {}),
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : 0,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
  };
}

function pickDefaultColor(roles: AgentRoleDefinition[]): string {
  const used = new Set(roles.map((role) => role.color));
  return (
    AGENT_ROLE_COLORS.find((color) => !used.has(color)) ??
    AGENT_ROLE_COLORS[roles.length % AGENT_ROLE_COLORS.length]
  );
}

export interface AgentRolesStore {
  list(): Promise<AgentRoleDefinition[]>;
  get(id: string): Promise<AgentRoleDefinition | null>;
  save(input: AgentRoleSaveInput): Promise<AgentRoleDefinition>;
  delete(id: string): Promise<boolean>;
  getSettings(): Promise<AgentRoleLibrarySettings>;
  saveSettings(input: unknown): Promise<AgentRoleLibrarySettings>;
}

/**
 * Pure-Node agent roles library store shared by Desktop Main and `apps/vps-daemon`.
 */
export function createAgentRolesStore(options: { getFilePath: () => string }): AgentRolesStore {
  const readLibrary = async (): Promise<AgentRoleLibrary> => {
    try {
      const raw = await fs.readFile(options.getFilePath(), 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      const list = Array.isArray(parsed) ? parsed : (parsed as { roles?: unknown[] })?.roles;
      const settings = normalizeAgentRoleSettings(
        Array.isArray(parsed) ? undefined : (parsed as { settings?: unknown })?.settings,
      );
      if (!Array.isArray(list)) return { roles: [], settings };
      const roles: AgentRoleDefinition[] = [];
      const seenIds = new Set<string>();
      for (const entry of list) {
        const role = normalizeRole(entry);
        if (role && !seenIds.has(role.id)) {
          seenIds.add(role.id);
          roles.push(role);
        }
      }
      return { roles, settings };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { roles: [], settings: normalizeAgentRoleSettings(undefined) };
      }
      throw err;
    }
  };

  const writeLibrary = async (library: AgentRoleLibrary): Promise<void> => {
    const filePath = options.getFilePath();
    await fs.mkdir(dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, `${JSON.stringify(library, null, 2)}\n`, 'utf8');
  };

  const writeRoles = async (roles: AgentRoleDefinition[]): Promise<void> => {
    const { settings } = await readLibrary();
    await writeLibrary({ roles, settings });
  };

  return {
    list: async () => (await readLibrary()).roles,

    get: async (id) => {
      const roles = (await readLibrary()).roles;
      return roles.find((role) => role.id === id) ?? null;
    },

    save: async (input) => {
      const name = sanitizeAgentRoleName(input.name ?? '');
      if (!name) throw new Error('Role name is required');
      const prompt = (input.prompt ?? '').trim().slice(0, AGENT_ROLE_PROMPT_MAX_LENGTH);

      const roles = (await readLibrary()).roles;
      const targetId = input.id?.trim();
      const existing = targetId ? roles.find((role) => role.id === targetId) : undefined;
      if (targetId && !existing) throw new Error(`Role not found: ${targetId}`);

      const duplicate = roles.find(
        (role) => role.id !== existing?.id && role.name.toLowerCase() === name.toLowerCase(),
      );
      if (duplicate) throw new Error(`A role named "${name}" already exists`);

      const now = Date.now();
      const color =
        input.color && isValidAgentRoleColor(input.color)
          ? input.color.toLowerCase()
          : (existing?.color ?? pickDefaultColor(roles));

      let external = existing?.external;
      if (input.external === null) {
        external = undefined;
      } else if (input.external !== undefined) {
        external = normalizeAgentRoleExternal(input.external);
        if (!external) {
          throw new Error('Invalid external driver: family must be claude-code or codex');
        }
      }

      if (!prompt && !external) throw new Error('Role prompt is required');

      if (existing) {
        existing.name = name;
        existing.color = color;
        existing.prompt = prompt;
        if (external) existing.external = external;
        else delete existing.external;
        existing.updatedAt = now;
        await writeRoles(roles);
        return existing;
      }

      const role: AgentRoleDefinition = {
        id: `role-${now.toString(36)}-${randomBytes(3).toString('hex')}`,
        name,
        color,
        prompt,
        ...(external ? { external } : {}),
        createdAt: now,
        updatedAt: now,
      };
      roles.push(role);
      await writeRoles(roles);
      return role;
    },

    delete: async (id) => {
      const roles = (await readLibrary()).roles;
      const next = roles.filter((role) => role.id !== id);
      if (next.length === roles.length) return false;
      await writeRoles(next);
      return true;
    },

    getSettings: async () => (await readLibrary()).settings,

    saveSettings: async (input) => {
      const { roles } = await readLibrary();
      const settings = normalizeAgentRoleSettings(input);
      await writeLibrary({ roles, settings });
      return settings;
    },
  };
}
