import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    'mcp-apps': 'src/mcp-apps.ts',
    'pty-locale': 'src/pty-locale.ts',
    'codex-sessions': 'src/codex-sessions.ts',
    'agy-sessions': 'src/agy-sessions.ts',
    'agent-roles': 'src/agent-roles.ts',
    'worker-dispatch': 'src/worker-dispatch.ts',
  },
  format: ['esm', 'cjs'],
  dts: true,
  clean: true,
  splitting: false,
  sourcemap: true,
  target: 'es2022',
});
