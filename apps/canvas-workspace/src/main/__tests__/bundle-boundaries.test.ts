import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

/**
 * Bundle boundary gate.
 *
 * Walks the STATIC import graph from the renderer entry (main.tsx) and fails
 * if any watch-listed package becomes statically reachable, which would
 * silently fold it back into the startup chunk. Maintained lazy boundaries:
 *  - renderer utils/mermaid.ts does `import('mermaid')` (keeps mermaid + its
 *    diagram sub-chunks out of the entry).
 *  - GraphPageLazy (B6) React.lazy-loads react-force-graph-2d + d3-force.
 *  - DefaultCanvasNode (C1/C6 + webview startup) React.lazy-loads the 6
 *    non-trivial node bodies (text/file/agent/frame/terminal/iframe), evicting
 *    editor packages and the embedded-browser scheduler from the entry.
 *  - modules/chat/lazy.tsx (C3) React.lazy-loads ChatPage + ChatPanel, evicting
 *    highlight.js + markdown-it + the chat tree.
 *  - WorkspaceTerminalPortal (C2) React.lazy-loads WorkspaceTerminalDock,
 *    evicting @xterm/xterm and its CSS from the startup closure.
 *  - federation.ts (C7) dynamic-imports @module-federation/runtime.
 *  - useCanvasSearch (chain B) dynamic-imports noteSearchExtension, evicting
 *    @tiptap/react + @tiptap/pm.
 *  - AppLazyBoundaries and conditional overlay shells keep Settings, Nodes,
 *    Reference Drawer, DevTools and infrequent Canvas controls off startup.
 *
 * When a new heavy dep lands statically, either lazy it and add it here, or
 * consciously accept the entry-size ratchet hit (perf/baselines.json).
 */

/** Packages that must NEVER be statically imported from the entry graph. */
const WATCHLIST = [
  // Local code editing is loaded only after opening a file.
  '@codemirror/view',
  '@codemirror/state',
  '@codemirror/language',
  '@codemirror/legacy-modes',
  '@codemirror/commands',
  '@codemirror/search',
  'mermaid',
  'react-force-graph-2d',
  // C1/C6: evicted by React.lazy-ing the 5 heavy node bodies.
  '@tiptap/starter-kit',
  'lowlight',
  // Chain B: noteSearchExtension is dynamic-imported from useCanvasSearch.
  '@tiptap/react',
  '@tiptap/pm',
  // C2: WorkspaceTerminalDock behind React.lazy (JS only — CSS is exempt).
  '@xterm/xterm',
  // C3: chat surfaces behind React.lazy (chat/lazy.tsx).
  'highlight.js',
  'markdown-it',
  // C7: federation runtime dynamic-imported on first plugin activation.
  '@module-federation/runtime',
];

const DYNAMIC_ONLY_MODULE_SUFFIXES = [
  '/modules/dock/internal/RightDock/FolderDockTab/index.tsx',
  '/modules/dock/internal/RightDock/FolderDockTab/CodeEditor.tsx',
  '/modules/settings/internal/Settings/index.tsx',
  '/modules/settings/internal/WorkspaceSettings/index.tsx',
  '/modules/workspace-nodes/internal/NodesPage/index.tsx',
  '/modules/workspace-nodes/internal/NodeDetailPage.tsx',
  '/modules/canvas/components/node-bodies/FileNodeBody/index.tsx',
  '/modules/canvas/components/node-bodies/TextNodeBody/index.tsx',
  '/modules/canvas/components/node-bodies/IframeNodeBody/index.tsx',
  '/modules/coding-agent/components/AgentNodeBody/index.tsx',
  '/modules/chat/components/ChatPanel/index.tsx',
  '/modules/chat/target/useRegisterChatTarget.ts',
  '/modules/chat/target/sessionScope.ts',
  '/modules/dock/internal/ReferenceDrawer/index.tsx',
  '/modules/canvas/components/canvas/CommandPalette/index.tsx',
  '/modules/canvas/components/canvas/SearchBar/index.tsx',
  '/modules/canvas/components/canvas/EdgeStylePanel/index.tsx',
  '/modules/artifacts/internal/ArtifactTabView/index.tsx',
  '/plugins/renderer/devtools/AgentDebugPage.tsx',
  '/plugins/renderer/devtools/ChatDebugTrace.tsx',
];

const testDir = dirname(fileURLToPath(import.meta.url));
const srcRoot = resolve(testDir, '../..'); // apps/canvas-workspace/src
const entryFile = join(srcRoot, 'renderer/src/main.tsx');
const packageJson = JSON.parse(readFileSync(resolve(srcRoot, '../package.json'), 'utf-8')) as {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

const RENDERER_ONLY_DEPENDENCIES = [
  '@codemirror/language',
  '@codemirror/legacy-modes',
  '@codemirror/commands',
  '@codemirror/search',
  '@codemirror/state',
  '@codemirror/view',
  '@module-federation/runtime',
  '@tiptap/extension-bubble-menu',
  '@tiptap/extension-code-block-lowlight',
  '@tiptap/extension-highlight',
  '@tiptap/extension-image',
  '@tiptap/extension-link',
  '@tiptap/extension-paragraph',
  '@tiptap/extension-placeholder',
  '@tiptap/extension-table',
  '@tiptap/extension-table-cell',
  '@tiptap/extension-table-header',
  '@tiptap/extension-table-row',
  '@tiptap/extension-task-item',
  '@tiptap/extension-task-list',
  '@tiptap/extension-underline',
  '@tiptap/pm',
  '@tiptap/react',
  '@tiptap/starter-kit',
  '@xterm/addon-fit',
  '@xterm/xterm',
  'highlight.js',
  'lowlight',
  'markdown-it',
  'markdown-it-task-lists',
  'mermaid',
  'react',
  'react-dom',
  'react-force-graph-2d',
  'tiptap-markdown',
  'wouter',
];

const RESOLVE_SUFFIXES = ['', '.ts', '.tsx', '/index.ts', '/index.tsx'];
// Static `import ... from 'x'`, `export ... from 'x'`, bare `import 'x'`.
// Dynamic `import('x')` deliberately does not match.
const IMPORT_RE = /(?:^|\n)\s*(?:import|export)\s+(?!type\b)(?:[^;'"]*?from\s+)?['"]([^'"]+)['"]/g;

const resolveRelative = (fromFile: string, spec: string): string | null => {
  const base = resolve(dirname(fromFile), spec);
  for (const suffix of RESOLVE_SUFFIXES) {
    const candidate = base + suffix;
    if (candidate.match(/\.(ts|tsx)$/) && existsSync(candidate)) return candidate;
  }
  return null; // css / assets / json — not part of the JS graph we gate
};

const packageName = (spec: string): string => {
  const parts = spec.split('/');
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
};

const collectStaticPackages = (startFile = entryFile): { packages: Set<string>; files: Set<string> } => {
  const seen = new Set<string>();
  const packages = new Set<string>();
  const queue = [startFile];

  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, 'utf-8');
    for (const match of source.matchAll(IMPORT_RE)) {
      const spec = match[1];
      // Style imports extract to CSS assets, not the entry JS chunk — a bare
      // `import '@xterm/xterm/css/xterm.css'` must not trip the JS watchlist.
      if (spec.endsWith('.css')) continue;
      if (spec.startsWith('.')) {
        const resolved = resolveRelative(file, spec);
        if (resolved) queue.push(resolved);
      } else {
        packages.add(packageName(spec));
      }
    }
  }
  return { packages, files: seen };
};

describe('bundle boundaries (static import graph from renderer entry)', () => {
  const { packages, files } = collectStaticPackages();

  it('walks a non-trivial graph (sanity)', () => {
    expect(files.size).toBeGreaterThan(50);
    expect(packages.has('react')).toBe(true);
  });

  it.each(DYNAMIC_ONLY_MODULE_SUFFIXES)('%s stays outside the startup graph', (suffix) => {
    expect(
      [...files].some((file) => file.endsWith(suffix)),
      `${suffix} became statically reachable from main.tsx; restore its lazy boundary`,
    ).toBe(false);
  });

  it.each(WATCHLIST)('%s stays dynamic-only (never in the startup chunk)', (pkg) => {
    expect(
      packages.has(pkg),
      `${pkg} became statically reachable from main.tsx — it will be folded into the eagerly-parsed entry chunk. Load it via import() instead (see utils/mermaid.ts).`,
    ).toBe(false);
  });

  it('mermaid lazy boundary still exists', () => {
    const mermaidUtil = readFileSync(
      join(srcRoot, 'renderer/src/utils/mermaid.ts'),
      'utf-8',
    );
    expect(mermaidUtil).toMatch(/import\(\s*['"]mermaid['"]\s*\)/);
  });

  it.each([
    'renderer/src/modules/dock/internal/WorkspaceTerminalDock/index.tsx',
    'renderer/src/modules/coding-agent/components/AgentNodeBody/index.tsx',
    'renderer/src/modules/canvas/components/node-bodies/TerminalNodeBody/index.tsx',
  ])('%s loads the xterm base styles with its lazy chunk', (path) => {
    const entry = readFileSync(join(srcRoot, path), 'utf-8');
    expect(entry).toContain("import '@xterm/xterm/css/xterm.css';");
  });

  // Plain frames render on the first screen of most canvases. Only
  // agent-team frames need the team UI, which pulls in xterm (about 500 KB of
  // startup chunks), so FrameNodeBody must load it through import().
  it('keeps the agent-team UI and xterm out of the frame body chunk', () => {
    const frameBody = join(srcRoot, 'renderer/src/modules/canvas/components/node-bodies/FrameNodeBody/index.tsx');
    const { packages, files } = collectStaticPackages(frameBody);
    expect(packages.has('@xterm/xterm')).toBe(false);
    expect([...files].some((file) => file.includes('/modules/agent-team/'))).toBe(false);
  });

  it('keeps highlight.js and its language pack out of the FolderDockTab chunk', () => {
    const folderDockTab = join(srcRoot, 'renderer/src/modules/dock/internal/RightDock/FolderDockTab/index.tsx');
    const { packages, files } = collectStaticPackages(folderDockTab);
    expect(packages.has('highlight.js')).toBe(false);
    expect([...files].some((file) => file.endsWith('/utils/syntaxHighlightLanguages.ts'))).toBe(false);
  });

});

describe('packaged dependency boundary', () => {
  it.each(RENDERER_ONLY_DEPENDENCIES)('%s is build-time only', (pkg) => {
    expect(packageJson.dependencies?.[pkg]).toBeUndefined();
    expect(packageJson.devDependencies?.[pkg]).toBeTypeOf('string');
  });
});

describe('main-process lazy boundaries', () => {
  it('minifies the production main bundle', () => {
    const config = readFileSync(resolve(srcRoot, '../electron.vite.config.ts'), 'utf-8');
    expect(config).toMatch(/main:\s*\{[\s\S]*?minify:\s*["']esbuild["']/);
  });

  it('loads Agent Teams only through dynamic imports', () => {
    const bootstrap = readFileSync(join(srcRoot, 'main/app/bootstrap.ts'), 'utf-8');
    const controlServer = readFileSync(join(srcRoot, 'main/runtime/control-server.ts'), 'utf-8');
    expect(bootstrap).not.toMatch(/from\s+["'][^"']*agent-teams\/(?:service|ipc|pty-bridge)["']/);
    expect(bootstrap).toMatch(/import\(['"]\.\.\/agent-teams\/runtime['"]\)/);
    expect(controlServer).toMatch(/import\(['"]\.\.\/agent-teams\/service['"]\)/);
  });

  it('loads Feishu and happy-dom implementations on demand', () => {
    const channel = readFileSync(join(srcRoot, 'plugins/main/channel/index.ts'), 'utf-8');
    const htmlPatch = readFileSync(join(srcRoot, 'main/agent/tools/web/html-patch.ts'), 'utf-8');
    expect(channel).toMatch(/import\(['"]\.\/channels\/feishu\/feishu-channel['"]\)/);
    expect(channel).not.toMatch(/from\s+['"]\.\/channels\/feishu\/feishu-channel['"]/);
    expect(htmlPatch).toMatch(/import\(['"]\.\.\/_shared\/html-patch['"]\)/);
  });
});
