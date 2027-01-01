import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { BuiltinToolsMap, type ToolExecutionContext } from 'pulse-coder-engine';
import { createVpsWorkerTools } from './agent-worker-tools.js';
import { isPathWithin } from './auth.js';
import type { PtyHub } from './pty-hub.js';
import { canUseRuntime, GLOBAL_CHAT_SCOPE_ID, type AuthPrincipal } from './shares.js';

export type RemoteBuiltinToolName = 'bash' | 'read' | 'write' | 'edit' | 'ls' | 'grep';
export type RemoteWorkerToolName = 'worker_dispatch' | 'worker_send' | 'worker_read_output';
const WORKER_TOOL_NAMES: readonly RemoteWorkerToolName[] = ['worker_dispatch', 'worker_send', 'worker_read_output'];

export interface ToolExecWorkerRuntime {
  ptyHub: PtyHub;
  resolveWorkspaceDir: (workspaceId: string, fallbackCwd?: string) => Promise<string>;
}

const SHARE_BLOCKED_SEGMENTS = new Set(['.pulse-coder', '.ssh', '.gnupg', '.aws']);

function hasBlockedShareSegment(absPath: string): boolean {
  return absPath.split(/[\\/]/).some((seg) => SHARE_BLOCKED_SEGMENTS.has(seg));
}

function resolveRemotePath(baseDir: string, target?: string, allowHomeExpand = true): string {
  if (!target || !target.trim()) return baseDir;
  const trimmed = target.trim();
  if (trimmed === '~') return allowHomeExpand ? homedir() : baseDir;
  if (trimmed.startsWith('~/')) return resolve(allowHomeExpand ? homedir() : baseDir, trimmed.slice(2));
  return isAbsolute(trimmed) ? trimmed : resolve(baseDir, trimmed);
}

function resolveToolInput(
  tool: RemoteBuiltinToolName,
  input: Record<string, unknown>,
  baseDir: string,
  allowHomeExpand = true,
): Record<string, unknown> {
  switch (tool) {
    case 'bash': {
      const command = typeof input.command === 'string' ? input.command : '';
      if (!command.trim()) throw new Error('command is required');
      return {
        ...input,
        command,
        cwd: resolveRemotePath(baseDir, typeof input.cwd === 'string' ? input.cwd : undefined, allowHomeExpand),
      };
    }
    case 'read':
    case 'write':
    case 'edit': {
      const rawPath = typeof input.filePath === 'string' ? input.filePath : '';
      if (!rawPath.trim()) throw new Error('filePath is required');
      return {
        ...input,
        filePath: resolveRemotePath(baseDir, rawPath, allowHomeExpand),
      };
    }
    case 'ls':
    case 'grep': {
      if (tool === 'grep' && (typeof input.pattern !== 'string' || !input.pattern)) {
        throw new Error('pattern is required');
      }
      return {
        ...input,
        path: resolveRemotePath(baseDir, typeof input.path === 'string' ? input.path : undefined, allowHomeExpand),
      };
    }
  }
}

async function assertShareToolTargetWithinRoot(rootDir: string, targetPath: string): Promise<void> {
  const resolvedRoot = resolve(rootDir);
  const resolvedTarget = resolve(targetPath);
  const [realRoot, realTarget] = await Promise.all([
    realpath(resolvedRoot).catch(() => resolvedRoot),
    realpath(resolvedTarget).catch(() => resolvedTarget),
  ]);
  if (
    !isPathWithin(resolvedRoot, resolvedTarget) ||
    !isPathWithin(realRoot, realTarget) ||
    hasBlockedShareSegment(resolvedTarget) ||
    hasBlockedShareSegment(realTarget)
  ) {
    throw Object.assign(new Error('forbidden: share token cannot access paths outside workspace root'), {
      statusCode: 403,
    });
  }
}

export async function executeRemoteBuiltinTool(
  tool: RemoteBuiltinToolName,
  input: Record<string, unknown>,
  baseDir: string,
  signal: AbortSignal,
  onChunk?: (stream: 'stdout' | 'stderr', text: string) => void,
  shareScopeRoot?: string,
): Promise<unknown> {
  const builtin = BuiltinToolsMap[tool];
  if (!builtin || typeof builtin.execute !== 'function') {
    throw new Error(`unsupported tool: ${String(tool)}`);
  }
  const resolvedInput = resolveToolInput(tool, input, baseDir, !shareScopeRoot);
  if (shareScopeRoot) {
    const candidate =
      typeof resolvedInput.filePath === 'string'
        ? resolvedInput.filePath
        : typeof resolvedInput.path === 'string'
          ? resolvedInput.path
          : typeof resolvedInput.cwd === 'string'
            ? resolvedInput.cwd
            : baseDir;
    await assertShareToolTargetWithinRoot(shareScopeRoot, candidate);
  }
  const context: ToolExecutionContext = {
    abortSignal: signal,
    ...(onChunk ? { onChunk } : {}),
  };
  return await builtin.execute(resolvedInput, context);
}

export async function handleToolExecRequest(
  req: IncomingMessage,
  res: ServerResponse,
  principal: AuthPrincipal,
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>,
  sendJson: (res: ServerResponse, status: number, body: unknown) => void,
  scopeWorkDir?: string,
  workerRuntime?: ToolExecWorkerRuntime,
): Promise<void> {
  if (!canUseRuntime(principal)) {
    sendJson(res, 403, { ok: false, error: 'forbidden: role cannot execute remote tools' });
    return;
  }

  const body = await readJsonBody(req);
  const tool = body.tool as RemoteBuiltinToolName | RemoteWorkerToolName;
  const input = (body.input && typeof body.input === 'object' ? body.input : {}) as Record<string, unknown>;
  const shareRoot = principal.kind === 'share' ? resolve(scopeWorkDir || homedir()) : undefined;
  const defaultDir = shareRoot ?? (scopeWorkDir ? resolve(scopeWorkDir) : homedir());
  const baseDir =
    typeof body.cwd === 'string' && body.cwd.trim()
      ? resolveRemotePath(defaultDir, body.cwd.trim(), !shareRoot)
      : defaultDir;

  if (shareRoot) {
    try {
      await assertShareToolTargetWithinRoot(shareRoot, baseDir);
    } catch (err) {
      sendJson(res, 403, { ok: false, error: err instanceof Error ? err.message : 'forbidden' });
      return;
    }
  }

  const controller = new AbortController();
  const onAbort = (): void => {
    if (!res.writableFinished) controller.abort();
  };
  res.once('close', onAbort);
  req.once('aborted', onAbort);

  const wantsStream =
    tool === 'bash' &&
    typeof req.headers.accept === 'string' &&
    req.headers.accept.includes('text/event-stream');

  if (wantsStream) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
  }

  const writeSse = (event: string, data: unknown): void => {
    if (res.writableEnded || res.destroyed) return;
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      /* client disconnected */
    }
  };

  try {
    if (WORKER_TOOL_NAMES.includes(tool as RemoteWorkerToolName)) {
      if (!workerRuntime) {
        sendJson(res, 501, { ok: false, error: `worker runtime unavailable for tool: ${String(tool)}` });
        return;
      }
      const requestedWorkspaceId =
        typeof body.workspaceId === 'string' && body.workspaceId.trim() ? body.workspaceId.trim() : '';
      const effectiveWorkspaceId =
        principal.kind === 'share'
          ? principal.share.workspaceId
          : requestedWorkspaceId || GLOBAL_CHAT_SCOPE_ID;
      const sessionId =
        typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined;
      const batchId =
        typeof body.batchId === 'string' && body.batchId.trim() ? body.batchId.trim() : undefined;
      const workerWorkDir =
        shareRoot ??
        (effectiveWorkspaceId !== GLOBAL_CHAT_SCOPE_ID
          ? await workerRuntime.resolveWorkspaceDir(
              effectiveWorkspaceId,
              typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : undefined,
            )
          : baseDir);
      if (tool === 'worker_send' || tool === 'worker_read_output') {
        const targetPtyId = typeof input.ptySessionId === 'string' ? input.ptySessionId.trim() : '';
        if (targetPtyId && !workerRuntime.ptyHub.canAccessSession(targetPtyId, principal)) {
          sendJson(res, 403, {
            ok: false,
            error: 'forbidden: share token cannot access PTY session outside its workspace',
          });
          return;
        }
      }
      let effectiveInput = input;
      if (tool === 'worker_dispatch' && typeof input.cwd === 'string' && input.cwd.trim()) {
        const resolvedCwd = resolveRemotePath(workerWorkDir, input.cwd.trim(), !shareRoot);
        if (shareRoot) {
          await assertShareToolTargetWithinRoot(shareRoot, resolvedCwd);
        }
        effectiveInput = { ...input, cwd: resolvedCwd };
      }
      const workerTools = createVpsWorkerTools({
        ptyHub: workerRuntime.ptyHub,
        interactiveWorkers: Boolean(sessionId),
        workspaceId: effectiveWorkspaceId,
        sessionId,
        batchId,
        workDir: workerWorkDir,
        principal,
      });
      const workerTool = workerTools[tool];
      const result = await workerTool.execute(effectiveInput, { abortSignal: controller.signal });
      if (!res.writableEnded) {
        sendJson(res, 200, { ok: true, result });
      }
      return;
    }

    const validTools: readonly RemoteBuiltinToolName[] = ['bash', 'read', 'write', 'edit', 'ls', 'grep'];
    if (!validTools.includes(tool as RemoteBuiltinToolName)) {
      sendJson(res, 400, { ok: false, error: `unsupported tool: ${String(tool)}` });
      return;
    }
    const result = await executeRemoteBuiltinTool(
      tool as RemoteBuiltinToolName,
      input,
      baseDir,
      controller.signal,
      wantsStream ? (stream, text) => writeSse('chunk', { stream, text }) : undefined,
      shareRoot,
    );
    if (!res.writableEnded) {
      if (wantsStream) {
        writeSse('result', { ok: true, result });
        res.end();
      } else {
        sendJson(res, 200, { ok: true, result });
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const statusCode =
      err && typeof err === 'object' && 'statusCode' in err && typeof (err as { statusCode?: unknown }).statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : 500;
    if (!res.writableEnded) {
      if (wantsStream) {
        writeSse('error', { ok: false, error: message });
        res.end();
      } else {
        sendJson(res, statusCode, { ok: false, error: message });
      }
    }
  } finally {
    res.off('close', onAbort);
    req.off('aborted', onAbort);
  }
}
