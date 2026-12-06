import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { isPathWithin, readJsonBody, sendJson } from './auth.js';
import { canUseRuntime, type AuthPrincipal } from './shares.js';

const FILE_PREVIEW_MAX_BYTES = 512 * 1024;
const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.DS_Store',
  'dist',
  '.next',
  '.nuxt',
  '__pycache__',
  '.venv',
]);

export interface RemoteDirEntry {
  name: string;
  type: 'file' | 'dir';
  children?: RemoteDirEntry[];
}

const formatError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const contentVersion = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

const validateEntryName = (name: string): string => {
  const trimmed = name.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' || /[\\/\0]/.test(trimmed)) {
    throw new Error('Enter a valid file or folder name');
  }
  return trimmed;
};

const SHARE_BLOCKED_SEGMENTS = new Set(['.pulse-coder', '.ssh', '.gnupg', '.aws']);

function hasBlockedShareSegment(absPath: string): boolean {
  return absPath.split(/[\\/]/).some((seg) => SHARE_BLOCKED_SEGMENTS.has(seg));
}

async function assertWithinScope(principal: AuthPrincipal, workDir: string, targetPath: string): Promise<void> {
  if (principal.kind !== 'share') return;
  const resolvedWork = resolve(workDir);
  const resolvedTarget = resolve(targetPath);
  const [realWork, realTarget] = await Promise.all([
    realpath(resolvedWork).catch(() => resolvedWork),
    realpath(resolvedTarget).catch(() => resolvedTarget),
  ]);
  if (
    !isPathWithin(resolvedWork, resolvedTarget) ||
    !isPathWithin(realWork, realTarget) ||
    hasBlockedShareSegment(resolvedTarget) ||
    hasBlockedShareSegment(realTarget)
  ) {
    throw Object.assign(new Error('Share token cannot access paths outside workDir'), { statusCode: 403 });
  }
}

async function listDirRecursive(
  dirPath: string,
  depth: number,
  maxDepth: number,
  includeHidden: boolean,
): Promise<RemoteDirEntry[]> {
  const entries = await readdir(dirPath, { withFileTypes: true });
  const result: RemoteDirEntry[] = [];
  for (const entry of entries) {
    if (!includeHidden && (entry.name.startsWith('.') || IGNORED_DIRS.has(entry.name))) continue;
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = (await stat(join(dirPath, entry.name))).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (isDir) {
      const item: RemoteDirEntry = { name: entry.name, type: 'dir' };
      if (depth < maxDepth) {
        try {
          item.children = await listDirRecursive(join(dirPath, entry.name), depth + 1, maxDepth, includeHidden);
        } catch {
          item.children = [];
        }
      }
      result.push(item);
    } else {
      result.push({ name: entry.name, type: 'file' });
    }
  }
  result.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return result;
}

async function readPreview(filePath: string) {
  if (!isAbsolute(filePath)) {
    return { ok: false as const, error: 'Expected an absolute file path' };
  }
  const file = await open(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile()) return { ok: true as const, kind: 'unsupported' as const };
    if (info.size > FILE_PREVIEW_MAX_BYTES) return { ok: true as const, kind: 'too-large' as const };
    const bytes = Buffer.alloc(FILE_PREVIEW_MAX_BYTES + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await file.read(bytes, size, bytes.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > FILE_PREVIEW_MAX_BYTES) return { ok: true as const, kind: 'too-large' as const };
    const data = bytes.subarray(0, size);
    if (data.includes(0)) return { ok: true as const, kind: 'unsupported' as const };
    try {
      const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
      return { ok: true as const, kind: 'text' as const, content, version: contentVersion(data) };
    } catch {
      return { ok: true as const, kind: 'unsupported' as const };
    }
  } finally {
    await file.close();
  }
}

async function resolveSafeParent(rootPath: string, parentPath: string): Promise<{ root: string; parent: string }> {
  if (!isAbsolute(rootPath)) throw new Error('Expected an absolute folder root');
  if (!isAbsolute(parentPath)) throw new Error('Expected an absolute parent path');
  const resolvedRoot = resolve(rootPath);
  const root = await realpath(resolvedRoot);
  const parent = resolve(parentPath);
  if (!isPathWithin(resolvedRoot, parent)) throw new Error('Path is outside the opened folder');
  const realParent = await realpath(parent);
  if (!isPathWithin(root, realParent)) throw new Error('Path resolves outside the opened folder');
  return { root, parent };
}

async function rejectExisting(targetPath: string): Promise<void> {
  try {
    await access(targetPath, constants.F_OK);
    throw new Error('A file or folder with that name already exists');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') throw error;
  }
}

export async function handleFsBrowseRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  principal: AuthPrincipal,
  workDir: string,
): Promise<boolean> {
  const paths = new Set([
    '/v1/fs/entries',
    '/v1/fs/preview',
    '/v1/fs/save',
    '/v1/fs/create',
    '/v1/fs/rename',
    '/v1/fs/trash',
  ]);
  if (!paths.has(url.pathname)) return false;

  if (!canUseRuntime(principal)) {
    sendJson(res, 403, {
      ok: false,
      code: 'forbidden',
      error: 'Collaborator or admin role required to browse remote files',
    });
    return true;
  }

  try {
    if (req.method === 'GET' && url.pathname === '/v1/fs/entries') {
      const home = homedir();
      const rawPath = url.searchParams.get('path')?.trim() || '';
      const includeHidden = url.searchParams.get('includeHidden') === '1';
      const rawDepth = Number.parseInt(url.searchParams.get('maxDepth') || '0', 10);
      const maxDepth = Number.isFinite(rawDepth) ? Math.min(Math.max(rawDepth, 0), 4) : 0;
      const expanded =
        !rawPath || rawPath === '~'
          ? workDir || home
          : rawPath.startsWith('~/')
            ? join(principal.kind === 'share' ? workDir : home, rawPath.slice(2))
            : rawPath;
      const targetDir = resolve(expanded);
      await assertWithinScope(principal, workDir, targetDir);
      const entries = await listDirRecursive(targetDir, 0, maxDepth, includeHidden);
      sendJson(res, 200, { ok: true, path: targetDir, entries });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/v1/fs/preview') {
      const rawPath = url.searchParams.get('path')?.trim() || '';
      if (!rawPath || !isAbsolute(rawPath)) {
        sendJson(res, 400, { ok: false, error: 'Expected an absolute file path' });
        return true;
      }
      const targetPath = resolve(rawPath);
      await assertWithinScope(principal, workDir, targetPath);
      const result = await readPreview(targetPath);
      sendJson(res, 200, result);
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/v1/fs/save') {
      const body = (await readJsonBody(req)) as {
        filePath?: string;
        content?: string;
        expectedVersion?: string;
      };
      if (
        typeof body.filePath !== 'string' ||
        !isAbsolute(body.filePath) ||
        typeof body.content !== 'string' ||
        typeof body.expectedVersion !== 'string' ||
        !body.expectedVersion ||
        Buffer.byteLength(body.content) > FILE_PREVIEW_MAX_BYTES ||
        body.content.includes('\0')
      ) {
        sendJson(res, 400, { ok: false, error: 'Invalid file save request' });
        return true;
      }
      const targetPath = resolve(body.filePath);
      await assertWithinScope(principal, workDir, targetPath);
      const existing = await readFile(targetPath);
      if (contentVersion(existing) !== body.expectedVersion) {
        sendJson(res, 200, {
          ok: false,
          conflict: true,
          error: 'File changed outside this editor. Reload before saving.',
        });
        return true;
      }
      const nextBytes = Buffer.from(body.content, 'utf8');
      await writeFile(targetPath, nextBytes);
      sendJson(res, 200, { ok: true, version: contentVersion(nextBytes) });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/v1/fs/create') {
      const body = (await readJsonBody(req)) as {
        rootPath?: string;
        parentPath?: string;
        name?: string;
        kind?: 'file' | 'directory';
      };
      const name = validateEntryName(body.name || '');
      const { parent } = await resolveSafeParent(body.rootPath || '', body.parentPath || '');
      await assertWithinScope(principal, workDir, parent);
      const targetPath = join(parent, name);
      await assertWithinScope(principal, workDir, targetPath);
      await rejectExisting(targetPath);
      if (body.kind === 'directory') await mkdir(targetPath);
      else await writeFile(targetPath, '', { encoding: 'utf8', flag: 'wx' });
      sendJson(res, 200, { ok: true, path: targetPath });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/v1/fs/rename') {
      const body = (await readJsonBody(req)) as {
        rootPath?: string;
        entryPath?: string;
        newName?: string;
      };
      const name = validateEntryName(body.newName || '');
      const rootPath = body.rootPath || '';
      const rawEntry = body.entryPath || '';
      if (!isAbsolute(rootPath) || !isAbsolute(rawEntry)) {
        sendJson(res, 400, { ok: false, error: 'Expected absolute paths' });
        return true;
      }
      const root = await realpath(resolve(rootPath));
      const entryPath = resolve(rawEntry);
      if (entryPath === resolve(rootPath) || entryPath === root) {
        sendJson(res, 400, { ok: false, error: 'The opened folder cannot be renamed' });
        return true;
      }
      const { parent } = await resolveSafeParent(rootPath, dirname(entryPath));
      const source = join(parent, entryPath.split(/[\\/]/).pop() || '');
      await assertWithinScope(principal, workDir, source);
      await access(source, constants.F_OK);
      const nextPath = join(parent, name);
      await assertWithinScope(principal, workDir, nextPath);
      if (nextPath === source) {
        sendJson(res, 200, { ok: true, path: nextPath });
        return true;
      }
      await rejectExisting(nextPath);
      await rename(source, nextPath);
      sendJson(res, 200, { ok: true, path: nextPath });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/v1/fs/trash') {
      const body = (await readJsonBody(req)) as {
        rootPath?: string;
        entryPath?: string;
      };
      const rootPath = body.rootPath || '';
      const rawEntry = body.entryPath || '';
      if (!isAbsolute(rootPath) || !isAbsolute(rawEntry)) {
        sendJson(res, 400, { ok: false, error: 'Expected absolute paths' });
        return true;
      }
      const root = await realpath(resolve(rootPath));
      const entryPath = resolve(rawEntry);
      if (entryPath === resolve(rootPath) || entryPath === root) {
        sendJson(res, 400, { ok: false, error: 'The opened folder cannot be deleted' });
        return true;
      }
      const { parent } = await resolveSafeParent(rootPath, dirname(entryPath));
      const target = join(parent, entryPath.split(/[\\/]/).pop() || '');
      await assertWithinScope(principal, workDir, target);
      await access(target, constants.F_OK);
      await rm(target, { recursive: true, force: false });
      sendJson(res, 200, { ok: true, path: target });
      return true;
    }

    sendJson(res, 405, { ok: false, error: 'Method not allowed' });
    return true;
  } catch (err) {
    const status =
      err && typeof err === 'object' && 'statusCode' in err && typeof err.statusCode === 'number'
        ? err.statusCode
        : 400;
    sendJson(res, status, { ok: false, error: formatError(err) });
    return true;
  }
}
