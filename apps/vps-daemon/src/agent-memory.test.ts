import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PulseStorage } from '@pulse-coder/storage';
import { afterEach, describe, expect, it } from 'vitest';
import { createVpsEngineTools } from './agent-engine-tools.js';
import {
  buildVpsMemoryPromptSection,
  buildVpsPromptProfileSection,
  forgetVpsMemory,
  listVpsMemory,
  saveVpsMemory,
} from './agent-memory.js';
import { listVpsSkills } from './agent-skills.js';
import { GLOBAL_CHAT_SCOPE_ID } from './shares.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe('vps-daemon agent memory, prompt-profile, and role isolation', () => {
  it('saves, deduplicates, lists, and forgets memories using desktop-compatible layout', async () => {
    const dataDir = await makeTempDir('pulse-vps-mem-');
    const first = await saveVpsMemory(dataDir, { kind: 'global' }, 'Prefer concise Chinese replies', 'preference');
    expect(first.updated).toBe(false);

    const dup = await saveVpsMemory(dataDir, { kind: 'global' }, '  prefer concise chinese replies ', 'rule');
    expect(dup.updated).toBe(true);
    expect(dup.entry.id).toBe(first.entry.id);
    expect(dup.entry.kind).toBe('rule');

    await saveVpsMemory(dataDir, { kind: 'workspace', workspaceId: 'ws-1' }, 'Use pnpm in this repo', 'decision');
    expect((await listVpsMemory(dataDir, { kind: 'global' })).length).toBe(1);
    expect((await listVpsMemory(dataDir, { kind: 'workspace', workspaceId: 'ws-1' })).length).toBe(1);

    const removed = await forgetVpsMemory(dataDir, { kind: 'global' }, first.entry.id);
    expect(removed.removed).toBe(1);
    expect(await listVpsMemory(dataDir, { kind: 'global' })).toEqual([]);
  });

  it('isolates global memory and prompt-profile from Share guests while exposing both to admin', async () => {
    const dataDir = await makeTempDir('pulse-vps-iso-');
    await saveVpsMemory(dataDir, { kind: 'global' }, 'Owner secret preference', 'preference');
    await saveVpsMemory(dataDir, { kind: 'workspace', workspaceId: 'ws-shared' }, 'Shared project rule', 'rule');
    await writeFile(
      join(dataDir, 'prompt-profile.json'),
      JSON.stringify({ preset: 'concise', customPrompt: 'Address me as Boss.' }),
      'utf-8',
    );

    const adminMem = await buildVpsMemoryPromptSection(dataDir, 'ws-shared', true);
    expect(adminMem).toContain('Owner secret preference');
    expect(adminMem).toContain('Shared project rule');

    const guestMem = await buildVpsMemoryPromptSection(dataDir, 'ws-shared', false);
    expect(guestMem).not.toContain('Owner secret preference');
    expect(guestMem).toContain('Shared project rule');

    const adminGlobalMem = await buildVpsMemoryPromptSection(dataDir, GLOBAL_CHAT_SCOPE_ID, true);
    expect(adminGlobalMem).toContain('Owner secret preference');
    expect(adminGlobalMem).not.toContain('Shared project rule');

    const adminProfile = await buildVpsPromptProfileSection(dataDir, true);
    expect(adminProfile).toContain('Reply Style — Concise');
    expect(adminProfile).toContain('Address me as Boss.');

    const guestProfile = await buildVpsPromptProfileSection(dataDir, false);
    expect(guestProfile).toBe('');
  });

  it('enforces admin vs editor vs viewer boundaries in memory tools', async () => {
    const dataDir = await makeTempDir('pulse-vps-tools-');
    const workDir = await makeTempDir('pulse-vps-work-');
    const storage = {} as PulseStorage;
    const signal = new AbortController().signal;

    // Admin can write global and workspace memory.
    const adminTools = createVpsEngineTools({
      storage,
      dataDir,
      workspaceId: 'ws-a',
      workDir,
      signal,
      isAdmin: true,
      canEditMemory: true,
    });
    await adminTools.memory_save.execute({ content: 'Admin personal note', scope: 'global', kind: 'fact' });
    await adminTools.memory_save.execute({ content: 'Project note', scope: 'workspace', kind: 'note' });

    // Share editor cannot read or write global memory, even if requesting scope='global'.
    const editorTools = createVpsEngineTools({
      storage,
      dataDir,
      workspaceId: 'ws-a',
      workDir,
      signal,
      isAdmin: false,
      canEditMemory: true,
      allowedWorkspaceId: 'ws-a',
    });
    const editorSave = (await editorTools.memory_save.execute({
      content: 'Attempted global write',
      scope: 'global',
    })) as { scope: string };
    expect(editorSave.scope).toBe('workspace');

    const editorList = (await editorTools.memory_list.execute({ scope: 'all' })) as {
      global?: unknown[];
      workspace?: Array<{ content: string }>;
    };
    expect(editorList.global).toBeUndefined();
    expect(editorList.workspace?.map((e) => e.content)).toContain('Attempted global write');
    expect(editorList.workspace?.map((e) => e.content)).not.toContain('Admin personal note');

    // Share viewer gets read-only memory_list on workspace only.
    const viewerTools = createVpsEngineTools({
      storage,
      dataDir,
      workspaceId: 'ws-a',
      workDir,
      signal,
      isAdmin: false,
      canEditMemory: false,
      allowedWorkspaceId: 'ws-a',
    });
    expect(viewerTools.memory_list).toBeDefined();
    expect(viewerTools.memory_save).toBeUndefined();
    expect(viewerTools.memory_forget).toBeUndefined();
  });

  it('excludes user-level skills when includeUserSkills is false', async () => {
    const workDir = await makeTempDir('pulse-vps-skills-');
    const wsSkillDir = join(workDir, '.pulse-coder', 'skills', 'proj-skill');
    await mkdir(wsSkillDir, { recursive: true });
    await writeFile(join(wsSkillDir, 'SKILL.md'), '---\nname: proj-skill\ndescription: Project only\n---\nBody', 'utf-8');

    const guestSkills = await listVpsSkills(workDir, false);
    expect(guestSkills.every((s) => s.source === 'workspace')).toBe(true);
    expect(guestSkills.map((s) => s.name)).toContain('proj-skill');
  });
});
