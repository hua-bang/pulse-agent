import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const execFileAsync = promisify(execFile);
import { expect, it } from 'vitest';
import { prepareNodeNative } from './prepare-native.mjs';

it('copies a loadable current-Node binding without rebuilding the installed dependency', async () => {
  const require = createRequire(import.meta.url);
  const Database = require('better-sqlite3');
  const installed = join(dirname(require.resolve('better-sqlite3/package.json')), 'build', 'Release', 'better_sqlite3.node');
  const digest = async (path) => createHash('sha256').update(await readFile(path)).digest('hex');
  const before = await digest(installed);
  const output = await mkdtemp(join(tmpdir(), 'canvas-native-build-'));
  try {
    const prepared = await prepareNodeNative(output);
    expect(prepared.destination).toBe(join(output, `${process.platform}-${process.arch}-${process.versions.modules}.node`));
    // The installed dependency may target a different Node ABI. The helper
    // must leave it unchanged and produce a loadable binding for this Node.
    expect(await digest(installed)).toBe(before);
    // The repository harness may preload an ABI shim for the installed
    // dependency. Validate the generated binding in a clean child process so
    // the explicit path is really loaded.
    const script = [
      'const Database = require("better-sqlite3");',
      'const db = new Database(":memory:", { nativeBinding: process.argv[1] });',
      'const result = { version: db.prepare("SELECT sqlite_version() AS version").get().version, integrity: db.pragma("integrity_check", { simple: true }) };',
      'db.close();',
      'process.stdout.write(JSON.stringify(result));',
    ].join('');
    const { stdout } = await execFileAsync(process.execPath, ['-e', script, prepared.destination], {
      env: { ...process.env, NODE_OPTIONS: '' },
    });
    const result = JSON.parse(stdout);
    expect(result.version).toBe(prepared.sqliteVersion);
    expect(result.integrity).toBe('ok');
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});
