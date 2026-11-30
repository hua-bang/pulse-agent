import { promises as fs } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { resolveRemoteWorkspaceTarget } from '../remote/client';

export const MAX_STAGED_FILE_BYTES = 32 * 1024 * 1024;

export function sanitizeDroppedFileName(rawName: string): string {
  const base = basename(rawName || 'file').replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').trim();
  const collapsed = base.replace(/\s+/g, ' ').replace(/^\.+/, '');
  if (!collapsed) return 'dropped-file';
  return collapsed.length > 160 ? collapsed.slice(0, 160) : collapsed;
}

const workspaceUploadsDir = (storeDir: string, workspaceId: string): string => {
  const root = resolve(storeDir);
  const uploadsDir = resolve(root, workspaceId, 'uploads');
  const child = relative(root, uploadsDir);
  if (!child || child.startsWith('..') || isAbsolute(child)) {
    throw new Error('Invalid workspace uploads directory');
  }
  return uploadsDir;
};

export interface StageDroppedFileOptions {
  storeDir: string;
  workspaceId: string;
  fileName: string;
  localPath?: string;
  base64?: string;
  now?: () => number;
  fetchImpl?: typeof fetch;
}

export interface StageDroppedFileResult {
  ok: boolean;
  filePath?: string;
  fileName?: string;
  remote?: boolean;
  error?: string;
}

/**
 * Stages a dropped non-image file (e.g. PDF) for the active workspace agent.
 * - VPS-bound workspace: uploads the file to the remote daemon's workspace
 *   `uploads/` directory and returns the remote filesystem path so the remote
 *   agent can read it immediately.
 * - Local workspace: returns `localPath` directly without copying, or writes
 *   `base64` bytes into `<storeDir>/<workspaceId>/uploads/`.
 */
export async function stageDroppedFile(
  options: StageDroppedFileOptions,
): Promise<StageDroppedFileResult> {
  const safeName = sanitizeDroppedFileName(options.fileName);
  const target = await resolveRemoteWorkspaceTarget(options.workspaceId).catch(() => null);

  if (target) {
    let buffer: Buffer;
    if (options.localPath) {
      const stat = await fs.stat(options.localPath);
      if (stat.size > MAX_STAGED_FILE_BYTES) {
        return { ok: false, error: `File exceeds the ${Math.round(MAX_STAGED_FILE_BYTES / (1024 * 1024))} MB limit.` };
      }
      buffer = await fs.readFile(options.localPath);
    } else if (typeof options.base64 === 'string') {
      buffer = Buffer.from(options.base64, 'base64');
      if (buffer.byteLength > MAX_STAGED_FILE_BYTES) {
        return { ok: false, error: `File exceeds the ${Math.round(MAX_STAGED_FILE_BYTES / (1024 * 1024))} MB limit.` };
      }
    } else {
      return { ok: false, error: 'Missing file content to upload.' };
    }

    const stamp = (options.now ?? Date.now)();
    const remoteFileName = `${stamp}-${safeName}`;
    const uri = `pulse-remote:///${target.remoteWorkspaceId}/uploads/${remoteFileName}`;
    const fetchFn = options.fetchImpl ?? fetch;
    const res = await fetchFn(`${target.endpoint}/v1/files?uri=${encodeURIComponent(uri)}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${target.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ base64: buffer.toString('base64') }),
    });
    const body = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      path?: string;
      error?: string;
      message?: string;
    };
    if (!res.ok || !body.ok) {
      return {
        ok: false,
        error: body.message || body.error || `Remote upload failed (HTTP ${res.status})`,
      };
    }
    return {
      ok: true,
      filePath: body.path || uri,
      fileName: safeName,
      remote: true,
    };
  }

  if (options.localPath) {
    return { ok: true, filePath: options.localPath, fileName: safeName, remote: false };
  }

  if (typeof options.base64 !== 'string') {
    return { ok: false, error: 'Missing file content.' };
  }
  const buffer = Buffer.from(options.base64, 'base64');
  if (buffer.byteLength > MAX_STAGED_FILE_BYTES) {
    return { ok: false, error: `File exceeds the ${Math.round(MAX_STAGED_FILE_BYTES / (1024 * 1024))} MB limit.` };
  }
  const uploadsDir = workspaceUploadsDir(options.storeDir, options.workspaceId);
  await fs.mkdir(uploadsDir, { recursive: true });
  const filePath = join(uploadsDir, `${(options.now ?? Date.now)()}-${safeName}`);
  await fs.writeFile(filePath, buffer);
  return { ok: true, filePath, fileName: safeName, remote: false };
}
