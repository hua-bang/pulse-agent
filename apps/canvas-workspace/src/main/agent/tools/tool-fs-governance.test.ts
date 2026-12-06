import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Governance ratchet preventing Canvas Agent tools from introducing raw local
 * `fs.mkdir` / `fs.writeFile` calls that break on remote/shared workspaces
 * (e.g. `EACCES: mkdir '/Users/<other-host>'`).
 *
 * Canvas assets belong in `workspaceFiles` (`@pulse-coder/storage`); project
 * `cwd` operations belong in the runtime host that actually owns `cwd`.
 */

const TOOLS_ROOT = join('src', 'main', 'agent', 'tools');
const CANVAS_TOOLS_ROOT = join(TOOLS_ROOT, 'canvas');

const RAW_FS_WRITE_PATTERN = /\b(?:fs\.)?(?:mkdir|mkdirSync|writeFile|writeFileSync)\s*\(/g;

// Ratchet baseline: may shrink or hold, never grow.
// Current entries: agents.ts (local-only fallback), _shared/web-image.ts,
// web/images.ts, web/screenshot.ts.
const MAX_RAW_FS_WRITES_IN_TOOLS = 8;

function collectProductionTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__') continue;
      results.push(...collectProductionTsFiles(full));
    } else if (
      entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.d.ts') &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.endsWith('.spec.ts')
    ) {
      results.push(full);
    }
  }
  return results;
}

describe('agent tools raw fs write ratchet governance', () => {
  it('does not grow raw fs.mkdir / fs.writeFile usage under src/main/agent/tools', () => {
    const files = collectProductionTsFiles(TOOLS_ROOT);
    let total = 0;
    const byFile: Record<string, number> = {};

    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      const count = (source.match(RAW_FS_WRITE_PATTERN) ?? []).length;
      if (count > 0) {
        total += count;
        byFile[file] = count;
      }
    }

    expect(
      total,
      `Raw fs.mkdir/fs.writeFile count in agent tools grew (${total} > ${MAX_RAW_FS_WRITES_IN_TOOLS}): ${JSON.stringify(byFile)}. Route canvas assets through workspaceFiles or keep cwd writes inside the owning runtime.`,
    ).toBeLessThanOrEqual(MAX_RAW_FS_WRITES_IN_TOOLS);
  });

  it('forbids raw fs.mkdir / fs.writeFile inside src/main/agent/tools/canvas', () => {
    const files = collectProductionTsFiles(CANVAS_TOOLS_ROOT);
    const offenders: string[] = [];

    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      if (RAW_FS_WRITE_PATTERN.test(source)) {
        offenders.push(file);
      }
      RAW_FS_WRITE_PATTERN.lastIndex = 0;
    }

    expect(
      offenders,
      `Canvas node tools must not call raw fs.mkdir/fs.writeFile (breaks on remote/shared workspaces): ${offenders.join(', ')}`,
    ).toEqual([]);
  });
});
