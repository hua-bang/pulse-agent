import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAgentRolesStore } from './agent-roles.js';
import { parseCodexSessionIndex } from './codex-sessions.js';
import { withUtf8Locale } from './pty-locale.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('Phase 4 shared helpers in @pulse-coder/canvas-agent-tools', () => {
  it('fills UTF-8 LANG only when locale vars are absent', () => {
    expect(withUtf8Locale({}, 'darwin')).toEqual({ LANG: 'en_US.UTF-8' });
    expect(withUtf8Locale({}, 'linux')).toEqual({ LANG: 'C.UTF-8' });
    expect(withUtf8Locale({ LC_ALL: 'zh_CN.UTF-8' }, 'darwin')).toEqual({ LC_ALL: 'zh_CN.UTF-8' });
    expect(withUtf8Locale({}, 'win32')).toEqual({});
  });

  it('parses Codex session_index.jsonl newest first and ignores malformed lines', () => {
    const parsed = parseCodexSessionIndex(
      [
        JSON.stringify({ id: 'old', thread_name: 'Old', updated_at: '2026-01-01T00:00:00Z' }),
        'not json',
        JSON.stringify({ id: 'new', thread_name: 'New', updated_at: '2026-06-01T00:00:00Z' }),
      ].join('\n'),
    );
    expect(parsed.map((e) => e.id)).toEqual(['new', 'old']);
  });

  it('persists Agent Roles and settings cleanly via createAgentRolesStore', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulse-roles-'));
    tempDirs.push(dir);
    const store = createAgentRolesStore({ getFilePath: () => join(dir, 'roles.json') });

    expect(await store.list()).toEqual([]);
    const created = await store.save({ name: 'Reviewer', prompt: 'Review code carefully' });
    expect(created.name).toBe('Reviewer');
    expect((await store.list()).map((r) => r.id)).toEqual([created.id]);

    const settings = await store.saveSettings({ allowRoleHandoff: true });
    expect(settings.allowRoleHandoff).toBe(true);
    expect((await store.getSettings()).allowRoleHandoff).toBe(true);

    expect(await store.delete(created.id)).toBe(true);
    expect(await store.list()).toEqual([]);
  });
});
