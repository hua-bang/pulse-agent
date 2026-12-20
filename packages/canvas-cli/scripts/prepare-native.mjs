import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

const packageRoot = fileURLToPath(new URL('..', import.meta.url));

/** Copy the installed Node binding; never rebuild a shared pnpm dependency. */
export async function prepareNodeNative(outputDir = join(packageRoot, 'dist', 'native')) {
  const require = createRequire(join(packageRoot, 'package.json'));
  const sqliteRoot = dirname(require.resolve('better-sqlite3/package.json'));
  const binding = join(sqliteRoot, 'build', 'Release', 'better_sqlite3.node');
  const Database = require('better-sqlite3');
  let sourceBinding = binding;
  let temporaryRoot;
  const externalNativeShim = Boolean(
    process.env.PULSE_SQLITE_NATIVE_BINDING || process.env.NODE_OPTIONS?.includes('binding.cjs'),
  );
  try {
    if (externalNativeShim) throw new Error('ERR_DLOPEN_FAILED: external native binding shim is active');
    const database = new Database(':memory:', { nativeBinding: sourceBinding });
    try {
      database.close();
    } catch {
      // The constructor already proved the binding is loadable.
    }
  } catch (error) {
    if (!(error instanceof Error) || !/NODE_MODULE_VERSION|compiled against a different Node\.js version|ERR_DLOPEN_FAILED/.test(error.message)) {
      throw error;
    }
    // The workspace may have been installed under another Node ABI. Download
    // the matching prebuilt artifact into a temporary directory. Never rebuild
    // or replace the shared pnpm dependency.
    temporaryRoot = await mkdtemp(join(tmpdir(), 'pulse-canvas-cli-native-'));
    await writeFile(join(temporaryRoot, 'package.json'), await readFile(join(sqliteRoot, 'package.json')));
    const prebuildInstall = require.resolve('prebuild-install/bin.js');
    await execFileAsync(process.execPath, [prebuildInstall, '--runtime', 'node', '--target', process.versions.node, '--force'], {
      cwd: temporaryRoot,
    });
    sourceBinding = join(temporaryRoot, 'build', 'Release', 'better_sqlite3.node');
  }

  let sqliteVersion;
  try {
    const database = new Database(':memory:', { nativeBinding: sourceBinding });
    try {
      sqliteVersion = database.prepare('SELECT sqlite_version() AS version').get().version;
    } finally {
      database.close();
    }
    await mkdir(outputDir, { recursive: true });
    const destination = join(outputDir, `${process.platform}-${process.arch}-${process.versions.modules}.node`);
    await copyFile(sourceBinding, destination);
    return { destination, sqliteVersion };
  } finally {
    if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { destination, sqliteVersion } = await prepareNodeNative();
  console.log(`SQLite ${sqliteVersion}: prepared Node binding ${destination}`);
}
