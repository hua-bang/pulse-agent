import { mkdtempSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { generateSystemPrompt } from './system.js';

describe('generateSystemPrompt', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('appends AGENTS.md after the built-in prompt instead of replacing it', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'prompt-'));
    writeFileSync(path.join(dir, 'AGENTS.md'), 'Use pnpm only.');
    vi.spyOn(process, 'cwd').mockReturnValue(dir);

    const prompt = generateSystemPrompt();

    expect(prompt).toContain('## Clarification Tool');
    expect(prompt).toContain('## Project instructions (AGENTS.md)\nUse pnpm only.');
    expect(prompt.indexOf('## Clarification Tool')).toBeLessThan(prompt.indexOf('Use pnpm only.'));
  });

  it('reports the real platform and the current working directory', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'prompt-'));
    vi.spyOn(process, 'cwd').mockReturnValue(dir);

    const prompt = generateSystemPrompt();

    expect(prompt).toContain(`Platform: ${process.platform}`);
    expect(prompt).toContain(`Working directory: ${dir}`);
    expect(prompt).not.toContain('apply_patch');
  });

  it('picks up AGENTS.md creation and edits after caching', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'prompt-cache-'));
    vi.spyOn(process, 'cwd').mockReturnValue(dir);

    expect(generateSystemPrompt()).not.toContain('## Project instructions (AGENTS.md)');

    const agentsPath = path.join(dir, 'AGENTS.md');
    writeFileSync(agentsPath, 'Rule v1.');
    // Ensure directory mtime advances on filesystems with coarse timestamp resolution.
    const nextDirTime = new Date(Date.now() + 2000);
    utimesSync(dir, nextDirTime, nextDirTime);
    expect(generateSystemPrompt()).toContain('Rule v1.');

    writeFileSync(agentsPath, 'Rule v2.');
    const nextFileTime = new Date(Date.now() + 4000);
    utimesSync(agentsPath, nextFileTime, nextFileTime);
    expect(generateSystemPrompt()).toContain('Rule v2.');
  });
});
