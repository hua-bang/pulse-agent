import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    sqlite: 'src/sqlite/index.ts',
    canvas: 'src/canvas-compat.ts',
    local: 'src/local.ts',
    'local-files': 'src/local-files.ts',
    'local-workspace-files': 'src/local-workspace-files.ts',
    'local-conversations': 'src/local-conversations.ts',
    remote: 'src/remote.ts',
    artifacts: 'src/artifacts.ts',
    references: 'src/references.ts',
    'workspace-manifest': 'src/workspace-manifest.ts',
  },
  format: ['esm', 'cjs'],
  dts: true,
  clean: true,
  splitting: false,
  sourcemap: true,
  target: 'es2022',
  external: ['better-sqlite3'],
});
