import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { repoRoot } from './test-support.mjs';
import { discoverWorkspaces } from './validation-data.mjs';

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'release', 'coverage', '.harness']);

function walkFiles(dir, predicate, results = []) {
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, predicate, results);
    } else if (predicate(full, entry.name)) {
      results.push(full);
    }
  }
  return results;
}

function isProductionSource(filePath) {
  return /\.(ts|tsx|js|mjs|cjs)$/.test(filePath) && !/(\.test\.|\.spec\.|__tests__)/.test(filePath);
}

function stripLineComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' ')).replace(/\/\/.*$/gm, '');
}

function findPatternViolations(dir, regex, allowFile = () => false) {
  const violations = [];
  for (const file of walkFiles(dir, isProductionSource)) {
    const rel = path.relative(repoRoot, file).split(path.sep).join('/');
    if (allowFile(rel)) continue;
    const stripped = stripLineComments(fs.readFileSync(file, 'utf8'));
    const lines = stripped.split(/\r?\n/);
    lines.forEach((line, index) => {
      if (regex.test(line)) {
        violations.push(`${rel}:${index + 1}: ${line.trim()}`);
      }
    });
  }
  return violations;
}

describe('repo-wide policy governance', () => {
  it('enforces pnpm-only lockfiles and pinned Node 22 engine', () => {
    const forbiddenLocks = walkFiles(
      repoRoot,
      (_full, name) => name === 'package-lock.json' || name === 'yarn.lock',
    ).map((file) => path.relative(repoRoot, file));
    expect(forbiddenLocks).toEqual([]);

    const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    expect(rootPkg.packageManager).toMatch(/^pnpm@/);
    expect(rootPkg.engines?.node).toBe('>=22.0.0');
    expect(fs.readFileSync(path.join(repoRoot, '.nvmrc'), 'utf8').trim()).toBe('22');
  });

  it('requires workspace:* for all internal workspace dependencies', () => {
    const workspaces = discoverWorkspaces(repoRoot);
    const workspaceNames = new Set(workspaces.map((ws) => ws.name));
    const violations = [];

    for (const ws of workspaces) {
      const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, ws.dir, 'package.json'), 'utf8'));
      for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
        for (const [dep, version] of Object.entries(pkg[field] ?? {})) {
          if (workspaceNames.has(dep) && version !== 'workspace:*') {
            violations.push(`${ws.dir}/package.json ${field}.${dep}=${version}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('preserves auxiliary apps/devtools-web served by remote-server', () => {
    expect(fs.existsSync(path.join(repoRoot, 'apps/devtools-web'))).toBe(true);
    const serverSrc = fs.readFileSync(path.join(repoRoot, 'apps/remote-server/src/server.ts'), 'utf8');
    expect(serverSrc).toContain('devtools-web');
  });

  it('keeps engine tools non-blocking and shell-safe (no execSync/spawnSync/shell:true)', () => {
    const violations = findPatternViolations(
      path.join(repoRoot, 'packages/engine/src/tools'),
      /\b(execSync|spawnSync)\b|shell\s*:\s*true/,
    );
    expect(violations).toEqual([]);
  });

  it('forbids raw stdout/stderr writes in engine and Ink UI sources', () => {
    const engineViolations = findPatternViolations(
      path.join(repoRoot, 'packages/engine/src'),
      /process\.(stdout|stderr)\.write\b/,
    );
    const inkViolations = findPatternViolations(
      path.join(repoRoot, 'packages/cli/src/ink'),
      /process\.(stdout|stderr)\.write\b/,
    );
    expect([...engineViolations, ...inkViolations]).toEqual([]);
  });

  it('enforces package import and size boundaries', () => {
    const orchestratorViolations = findPatternViolations(
      path.join(repoRoot, 'packages/engine/src/orchestrator'),
      /from\s+['"]\.\.\/(core|ai|plugin|tools|Engine)\b/,
    );
    expect(orchestratorViolations).toEqual([]);

    const storageViolations = findPatternViolations(
      path.join(repoRoot, 'packages/storage/src'),
      /from\s+['"](electron|.*apps\/)/,
    );
    expect(storageViolations).toEqual([]);

    const canvasToolsDir = path.join(repoRoot, 'packages/canvas-agent-tools/src');
    const canvasToolsImportViolations = findPatternViolations(
      canvasToolsDir,
      /from\s+['"](electron|.*apps\/(canvas-workspace|vps-daemon))/,
    );
    expect(canvasToolsImportViolations).toEqual([]);

    const oversizedCanvasToolFiles = walkFiles(canvasToolsDir, isProductionSource)
      .map((file) => ({
        rel: path.relative(repoRoot, file).split(path.sep).join('/'),
        lines: fs.readFileSync(file, 'utf8').split(/\r?\n/).length,
      }))
      .filter((entry) => entry.lines > 500);
    expect(oversizedCanvasToolFiles).toEqual([]);

    const modelRegistrySrc = stripLineComments(
      fs.readFileSync(path.join(repoRoot, 'packages/cli/src/models/model-registry.ts'), 'utf8'),
    );
    expect(modelRegistrySrc).not.toMatch(/from\s+['"]pulse-coder-engine/);
  });

  it('restricts FitAddon .fit() calls to the safe terminal helper', () => {
    const allowed = 'apps/canvas-workspace/src/renderer/src/modules/coding-agent/components/AgentNodeBody/utils/terminal.ts';
    const violations = findPatternViolations(
      path.join(repoRoot, 'apps/canvas-workspace/src'),
      /\.fit\(\)/,
      (rel) => rel === allowed,
    );
    expect(violations).toEqual([]);
  });

  it('keeps apps/telemetry-gateway free of runtime dependencies', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'apps/telemetry-gateway/package.json'), 'utf8'));
    expect(Object.keys(pkg.dependencies ?? {})).toEqual([]);
  });

  it('forbids duplicate .pulse-coder skill copies in sub-packages and hardcoded /root/ paths', () => {
    expect(fs.existsSync(path.join(repoRoot, 'packages/cli/.pulse-coder'))).toBe(false);
    expect(fs.existsSync(path.join(repoRoot, 'apps/remote-server/.pulse-coder/skills'))).toBe(false);
    expect(fs.existsSync(path.join(repoRoot, 'apps/remote-server/.pulse-coder/agents'))).toBe(false);
    expect(fs.existsSync(path.join(repoRoot, 'apps/remote-server/.agents'))).toBe(false);

    const pulseConfigs = walkFiles(
      repoRoot,
      (full, name) => full.includes(`${path.sep}.pulse-coder${path.sep}`) && name.endsWith('.json'),
    );
    const hardcodedRootPaths = [];
    for (const file of pulseConfigs) {
      const content = fs.readFileSync(file, 'utf8');
      if (/"\/root\//.test(content)) {
        hardcodedRootPaths.push(path.relative(repoRoot, file));
      }
    }
    expect(hardcodedRootPaths).toEqual([]);
  });
});
