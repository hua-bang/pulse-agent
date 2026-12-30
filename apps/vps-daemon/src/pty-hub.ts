import {
  formatWorkerSubmission,
  sharedStructuredWorkerManager,
} from '@pulse-coder/canvas-agent-tools';
import { withUtf8Locale } from '@pulse-coder/canvas-agent-tools/pty-locale';
import { execFile } from 'node:child_process';
import { accessSync, chmodSync, constants, existsSync, readdirSync } from 'node:fs';
import { readlink } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir, platform } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Duplex } from 'node:stream';
import { readJsonBody, sendJson, writeSseFrame } from './auth.js';
import type { WorkspaceDirRegistry } from './agent-workdir.js';
import { resolveStorageScopeId, type AuthPrincipal } from './shares.js';
import { acceptWebSocket, rejectUpgrade, type WsConnection } from './ws-frame.js';

function expandHome(dir: string): string {
  if (dir === '~') return homedir();
  if (dir.startsWith('~/')) return `${homedir()}/${dir.slice(2)}`;
  return dir;
}

/**
 * Collect common user CLI bin directories (nvm, fnm, volta, pnpm, npm-global,
 * bun, ~/.local/bin, etc.) so non-interactive daemons started via SSH/nohup/systemd
 * still detect CLIs installed in interactive shell profiles (~/.bashrc).
 */
export function buildAugmentedPath(existingPath?: string, homeDir = homedir()): string {
  const candidates: string[] = [
    join(homeDir, '.pulse-vps-daemon', 'bin'),
    join(homeDir, '.local', 'bin'),
    join(homeDir, '.claude', 'local'),
    join(homeDir, '.local', 'share', 'pnpm'),
    join(homeDir, '.pnpm-global', 'bin'),
    join(homeDir, '.npm-global', 'bin'),
    join(homeDir, '.yarn', 'bin'),
    join(homeDir, '.volta', 'bin'),
    join(homeDir, '.bun', 'bin'),
    join(homeDir, '.cargo', 'bin'),
    join(homeDir, '.asdf', 'shims'),
    join(homeDir, '.mise', 'shims'),
    join(homeDir, '.fnm', 'current', 'bin'),
  ];
  const nvmVersionsDir = join(homeDir, '.nvm', 'versions', 'node');
  try {
    if (existsSync(nvmVersionsDir)) {
      const versions = readdirSync(nvmVersionsDir)
        .filter((name) => name.startsWith('v'))
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const ver of versions) {
        candidates.push(join(nvmVersionsDir, ver, 'bin'));
      }
    }
  } catch {
    // Ignore unreadable nvm directory.
  }
  candidates.push('/opt/homebrew/bin', '/usr/local/bin');

  const seen = new Set<string>();
  const result: string[] = [];
  for (const dir of candidates) {
    if (!seen.has(dir) && existsSync(dir)) {
      seen.add(dir);
      result.push(dir);
    }
  }
  for (const part of (existingPath ?? '').split(':')) {
    const trimmed = part.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result.join(':');
}

function findExecutableInPath(command: string, pathValue: string): string | undefined {
  for (const dir of pathValue.split(':')) {
    if (!dir) continue;
    const full = join(dir, command);
    try {
      accessSync(full, constants.X_OK);
      return full;
    } catch {
      // Continue searching PATH.
    }
  }
  return undefined;
}

/**
 * Pick the first candidate that exists on this host. Clients may send a
 * desktop-local folder (for example a macOS path) that does not exist on the
 * VPS, so the configured VPS folder is tried before the daemon default.
 */
export function resolveSpawnCwd(candidates: Array<string | undefined>, defaultCwd: string): string {
  for (const raw of candidates) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    const dir = expandHome(trimmed);
    if (existsSync(dir)) return dir;
  }
  return defaultCwd;
}

export interface ManagedPtyProcess {
  readonly pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  onData(listener: (data: string) => void): { dispose(): void } | void;
  onExit(listener: (event: { exitCode: number }) => void): { dispose(): void } | void;
}

export type PtySpawner = (options: {
  shell: string;
  args?: string[];
  cols: number;
  rows: number;
  cwd: string;
  env: Record<string, string>;
}) => Promise<ManagedPtyProcess>;

interface PtySessionRecord {
  id: string;
  workspaceId?: string;
  cwd: string;
  cols: number;
  rows: number;
  proc: ManagedPtyProcess;
  scrollback: string;
  subscribers: Set<ServerResponse>;
  wsSubscribers: Set<WsConnection>;
  exited: boolean;
  exitCode?: number;
  /** Total characters ever emitted; stream frames carry it as `offset`. */
  outputChars: number;
}

const MAX_SCROLLBACK_CHARS = 128 * 1024;

export function parseLsofCwdOutput(stdout: string): string | null {
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith('n') && line.length > 1) {
      const path = line.slice(1).trim();
      if (path) return path;
    }
  }
  return null;
}

/**
 * Output a client missed since `since`. If the gap is larger than the retained
 * scrollback (or `since` is ahead of a restarted same-id session), replay the
 * whole scrollback.
 */
export function missedOutput(
  record: { scrollback: string; outputChars: number },
  since: number,
): string {
  const missed = record.outputChars - since;
  if (missed <= 0) return '';
  return missed >= record.scrollback.length ? record.scrollback : record.scrollback.slice(-missed);
}

function pickShell(): string {
  if (platform() === 'win32') return 'powershell.exe';
  for (const candidate of [
    process.env.SHELL,
    '/bin/zsh',
    '/bin/bash',
    '/usr/bin/bash',
    '/bin/sh',
  ]) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return '/bin/sh';
}

async function loadNodePty(): Promise<typeof import('node-pty')> {
  // Prefer CJS require so NODE_PATH (e.g. Electron app.asar.unpacked/node_modules) is honored.
  if (typeof require === 'function') {
    try {
      return require('node-pty') as typeof import('node-pty');
    } catch {
      // Fall through to ESM import in dev/vitest ESM contexts.
    }
  }
  return import('node-pty');
}

let spawnHelperChecked = false;

function ensureNodePtySpawnHelperExecutable(): void {
  if (spawnHelperChecked || platform() === 'win32' || typeof require !== 'function') return;
  spawnHelperChecked = true;
  try {
    const unixTerminalPath = require.resolve('node-pty/lib/unixTerminal');
    const rawRoot = resolve(dirname(unixTerminalPath), '..');
    const unpackedRoot = rawRoot.replace(/app\.asar(?=[\\/])/, 'app.asar.unpacked');
    for (const root of new Set([unpackedRoot, rawRoot])) {
      for (const helperPath of [
        join(root, 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper'),
        join(root, 'build', 'Release', 'spawn-helper'),
        join(root, 'build', 'Debug', 'spawn-helper'),
      ]) {
        if (!existsSync(helperPath)) continue;
        try {
          chmodSync(helperPath, 0o755);
        } catch {
          // Best effort.
        }
      }
    }
  } catch {
    // Ignore resolution failures; node-pty will report them if fatal.
  }
}

async function defaultPtySpawner(options: {
  shell: string;
  args?: string[];
  cols: number;
  rows: number;
  cwd: string;
  env: Record<string, string>;
}): Promise<ManagedPtyProcess> {
  ensureNodePtySpawnHelperExecutable();
  const pty = await loadNodePty();
  const shellArgs = /(?:^|\/)(?:bash|zsh|sh)$/.test(options.shell) ? ['-l'] : [];
  const env = { ...options.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const proc = pty.spawn(options.shell, options.args ?? shellArgs, {
    name: 'xterm-256color',
    cols: options.cols,
    rows: options.rows,
    cwd: options.cwd,
    env,
  });
  return {
    pid: proc.pid,
    write: (data: string) => proc.write(data),
    resize: (cols: number, rows: number) => proc.resize(cols, rows),
    kill: () => proc.kill(),
    onData: (listener) => proc.onData(listener),
    onExit: (listener) => proc.onExit(listener),
  };
}

/**
 * Persistent PTY hub on the VPS.
 * Client disconnects only detach the listener; the underlying shell/agent
 * process keeps running and retains a bounded scrollback buffer for reattach.
 */
export class PtyHub {
  private readonly sessions = new Map<string, PtySessionRecord>();
  private readonly spawner: PtySpawner;

  constructor(
    private readonly defaultCwd: string = homedir(),
    spawner?: PtySpawner,
    private readonly dataDir?: string,
    private readonly workspaceDirs?: WorkspaceDirRegistry,
  ) {
    this.spawner = spawner ?? defaultPtySpawner;
    if (this.dataDir) {
      sharedStructuredWorkerManager.enablePersistence(join(this.dataDir, 'worker-snapshots.json'));
    }
    sharedStructuredWorkerManager.ensureHookWatcher();
  }

  private reconcileDeadTerminal(sessionId: string) {
    const snap = sharedStructuredWorkerManager.getSnapshot(sessionId);
    if (!snap || snap.mode !== 'terminal' || snap.finishedAt !== undefined) return snap;
    const rec = this.sessions.get(sessionId);
    if (!rec || rec.exited) {
      sharedStructuredWorkerManager.markTerminalExited(sessionId, rec?.exitCode ?? null);
      return sharedStructuredWorkerManager.getSnapshot(sessionId);
    }
    return snap;
  }

  private canAccessSession(id: string, principal: AuthPrincipal): boolean {
    if (principal.kind === 'admin') return true;
    const snapshot = sharedStructuredWorkerManager.getSnapshot(id);
    if (
      snapshot?.ownerScopeId &&
      snapshot.workspaceId &&
      resolveStorageScopeId(principal, snapshot.workspaceId) !== snapshot.ownerScopeId
    )
      return false;
    const existing = this.sessions.get(id);
    if (!existing && snapshot?.interactive)
      return (
        snapshot.workspaceId === principal.share.workspaceId ||
        snapshot.ownerScopeId === resolveStorageScopeId(principal, '__global_chat__')
      );
    if (!existing) return true;
    return existing.workspaceId === principal.share.workspaceId;
  }

  async spawnOrReuse(
    payload: {
      id: string;
      workspaceId?: string;
      cols?: number;
      rows?: number;
      cwd?: string;
      /** Used when `cwd` does not exist on this host (e.g. a desktop-local path). */
      fallbackCwd?: string;
      env?: Record<string, string | undefined>;
    },
    principal: AuthPrincipal = { kind: 'admin' },
    // Internal only. Never use request-body fields to choose a program.
    worker?: { command: string; args: string[] },
  ): Promise<
    | { ok: true; pid: number; reused: boolean; cols: number; rows: number }
    | { ok: false; error: string; forbidden?: boolean }
  > {
    const id = payload.id?.trim();
    if (!id) return { ok: false, error: 'Missing PTY session id' };

    const requestedWs = payload.workspaceId?.trim() || undefined;
    if (principal.kind === 'share' && requestedWs && requestedWs !== principal.share.workspaceId) {
      return {
        ok: false,
        forbidden: true,
        error: 'Share token cannot spawn PTY for another workspace',
      };
    }
    const effectiveWorkspaceId =
      principal.kind === 'share' ? principal.share.workspaceId : requestedWs;

    const existing = this.sessions.get(id);
    if (existing && !existing.exited) {
      if (principal.kind === 'share' && existing.workspaceId !== principal.share.workspaceId) {
        return {
          ok: false,
          forbidden: true,
          error: 'Share token cannot access PTY session outside its workspace',
        };
      }
      if (worker) return { ok: false, error: 'Worker PTY already exists' };
      // Do not resize an existing live PTY when another client attaches;
      // otherwise opening a mobile/zoomed peer shrinks the active host TUI.
      return {
        ok: true,
        pid: existing.proc.pid,
        reused: true,
        cols: existing.cols,
        rows: existing.rows,
      };
    }

    if (!worker && sharedStructuredWorkerManager.getSnapshot(id)?.interactive) {
      return { ok: false, error: 'This Worker process has ended' };
    }

    // Web clients do not know the workspace folder, so a workspace terminal
    // opens where that workspace's agent runs, not in the daemon default.
    const cwd =
      effectiveWorkspaceId && this.workspaceDirs
        ? resolveSpawnCwd(
            [payload.cwd],
            await this.workspaceDirs.resolve(effectiveWorkspaceId, payload.fallbackCwd, principal),
          )
        : resolveSpawnCwd([payload.cwd, payload.fallbackCwd], this.defaultCwd);
    const baseEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === 'string') baseEnv[k] = v;
    }
    if (payload.env) {
      for (const [k, v] of Object.entries(payload.env)) {
        if (typeof v === 'string') baseEnv[k] = v;
      }
    }
    const vpsBinDir = `${homedir()}/.pulse-vps-daemon/bin`;
    if (existsSync(vpsBinDir)) {
      baseEnv.PATH = baseEnv.PATH ? `${vpsBinDir}:${baseEnv.PATH}` : vpsBinDir;
    }
    if (this.dataDir && !baseEnv.PULSE_CANVAS_DATA_DIR) {
      baseEnv.PULSE_CANVAS_DATA_DIR = this.dataDir;
    }
    baseEnv.TERM = 'xterm-256color';
    baseEnv.COLORTERM = 'truecolor';
    Object.assign(baseEnv, withUtf8Locale(baseEnv, platform()));
    if (platform() !== 'win32') {
      baseEnv.PATH = buildAugmentedPath(baseEnv.PATH);
    }

    const initialCols = Math.min(500, Math.max(2, Math.floor(payload.cols ?? 120)));
    const initialRows = Math.min(200, Math.max(1, Math.floor(payload.rows ?? 32)));

    try {
      const proc = await this.spawner({
        shell: worker?.command ?? pickShell(),
        args: worker?.args,
        cols: initialCols,
        rows: initialRows,
        cwd,
        env: baseEnv,
      });
      const record: PtySessionRecord = {
        id,
        ...(effectiveWorkspaceId ? { workspaceId: effectiveWorkspaceId } : {}),
        cwd,
        cols: initialCols,
        rows: initialRows,
        proc,
        scrollback: '',
        subscribers: new Set(),
        wsSubscribers: new Set(),
        exited: false,
        outputChars: 0,
      };
      this.sessions.set(id, record);

      proc.onData((data) => {
        record.scrollback += data;
        record.outputChars += data.length;
        if (record.scrollback.length > MAX_SCROLLBACK_CHARS) {
          record.scrollback = record.scrollback.slice(-MAX_SCROLLBACK_CHARS);
        }
        if (record.subscribers.size > 0) {
          const frame = `event: data\ndata: ${JSON.stringify({ data, offset: record.outputChars })}\n\n`;
          for (const sub of record.subscribers) {
            // A dropped stalled reader reconnects with `since` and catches up.
            if (!writeSseFrame(sub, frame)) record.subscribers.delete(sub);
          }
        }
        if (record.wsSubscribers.size > 0) {
          const wsFrame = JSON.stringify({ type: 'data', data, offset: record.outputChars });
          for (const ws of record.wsSubscribers) {
            try {
              ws.sendText(wsFrame);
            } catch {
              record.wsSubscribers.delete(ws);
            }
          }
        }
      });

      proc.onExit(({ exitCode }) => {
        record.exited = true;
        record.exitCode = exitCode;
        const frame = `event: exit\ndata: ${JSON.stringify({ exitCode })}\n\n`;
        for (const sub of record.subscribers) {
          try {
            sub.write(frame);
            sub.end();
          } catch {
            /* ignore */
          }
        }
        record.subscribers.clear();
        const wsFrame = JSON.stringify({ type: 'exit', exitCode });
        for (const ws of record.wsSubscribers) {
          try {
            ws.sendText(wsFrame);
            ws.close(1000);
          } catch {
            /* ignore */
          }
        }
        record.wsSubscribers.clear();
        this.sessions.delete(id);
        sharedStructuredWorkerManager.markTerminalExited(id, exitCode);
      });

      return { ok: true, pid: proc.pid, reused: false, cols: initialCols, rows: initialRows };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  attachStream(
    id: string,
    req: IncomingMessage,
    res: ServerResponse,
    includeScrollback = true,
    since?: number,
  ): void {
    const record = this.sessions.get(id);
    if (!record) {
      sendJson(res, 404, { ok: false, error: `PTY session not found: ${id}` });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const replay =
      since === undefined
        ? includeScrollback
          ? record.scrollback
          : ''
        : missedOutput(record, since);
    res.write(
      `event: resize\ndata: ${JSON.stringify({ cols: record.cols, rows: record.rows })}\n\n`,
    );
    if (replay.length > 0 || since !== undefined) {
      res.write(
        `event: data\ndata: ${JSON.stringify({ data: replay, offset: record.outputChars })}\n\n`,
      );
    }
    if (record.exited) {
      res.write(`event: exit\ndata: ${JSON.stringify({ exitCode: record.exitCode ?? 0 })}\n\n`);
      res.end();
      return;
    }
    record.subscribers.add(res);
    const keepalive = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        /* ignore */
      }
    }, 20_000);
    keepalive.unref();

    req.on('close', () => {
      clearInterval(keepalive);
      record.subscribers.delete(res);
    });
  }

  write(
    id: string,
    data: string,
    options?: { origin?: 'user' | 'router'; kind?: 'followup' | 'approval' },
  ): boolean {
    const record = this.sessions.get(id);
    if (!record || record.exited) return false;
    record.proc.write(data);
    if (options?.kind === 'approval') {
      sharedStructuredWorkerManager.markTerminalApproval(id);
    } else {
      sharedStructuredWorkerManager.markTerminalInput(id, data, options?.origin ?? 'user');
    }
    return true;
  }

  resize(id: string, cols: number, rows: number): boolean {
    const record = this.sessions.get(id);
    if (!record || record.exited) return false;
    if (!Number.isFinite(cols) || !Number.isFinite(rows)) return false;
    const safeCols = Math.min(500, Math.max(2, Math.floor(cols)));
    const safeRows = Math.min(200, Math.max(1, Math.floor(rows)));
    if (record.cols === safeCols && record.rows === safeRows) return true;
    try {
      record.proc.resize(safeCols, safeRows);
      record.cols = safeCols;
      record.rows = safeRows;
      if (record.subscribers.size > 0) {
        const frame = `event: resize\ndata: ${JSON.stringify({ cols: safeCols, rows: safeRows })}\n\n`;
        for (const sub of record.subscribers) {
          if (!writeSseFrame(sub, frame)) record.subscribers.delete(sub);
        }
      }
      if (record.wsSubscribers.size > 0) {
        const wsFrame = JSON.stringify({ type: 'resize', cols: safeCols, rows: safeRows });
        for (const ws of record.wsSubscribers) {
          try {
            ws.sendText(wsFrame);
          } catch {
            record.wsSubscribers.delete(ws);
          }
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  kill(id: string): boolean {
    const record = this.sessions.get(id);
    if (!record) return false;
    record.exited = true;
    try {
      record.proc.kill();
    } catch {
      /* ignore */
    }
    const sseExit = `event: exit\ndata: ${JSON.stringify({ exitCode: 0 })}\n\n`;
    for (const sub of record.subscribers) {
      try {
        sub.write(sseExit);
        sub.end();
      } catch {
        /* ignore */
      }
    }
    record.subscribers.clear();
    const wsExit = JSON.stringify({ type: 'exit', exitCode: 0 });
    for (const ws of record.wsSubscribers) {
      try {
        ws.sendText(wsExit);
        ws.close(1000);
      } catch {
        /* ignore */
      }
    }
    record.wsSubscribers.clear();
    this.sessions.delete(id);
    return true;
  }

  handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    url: URL,
    principal: AuthPrincipal = { kind: 'admin' },
  ): boolean {
    const match = /^\/v1\/pty\/([^/]+)\/ws$/.exec(url.pathname);
    if (!match) return false;
    const sessionId = decodeURIComponent(match[1]);
    if (!this.canAccessSession(sessionId, principal)) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return true;
    }
    const record = this.sessions.get(sessionId);
    if (!record) {
      rejectUpgrade(socket, 404, 'PTY session not found');
      return true;
    }
    const ws = acceptWebSocket(req, socket, head);
    if (!ws) return true;

    const includeScrollback = url.searchParams.get('scrollback') !== '0';
    const sinceRaw = url.searchParams.get('since');
    const since = sinceRaw !== null && /^\d+$/.test(sinceRaw) ? Number(sinceRaw) : undefined;
    const replay =
      since === undefined
        ? includeScrollback
          ? record.scrollback
          : ''
        : missedOutput(record, since);
    ws.sendText(JSON.stringify({ type: 'resize', cols: record.cols, rows: record.rows }));
    if (replay.length > 0 || since !== undefined || includeScrollback) {
      ws.sendText(JSON.stringify({ type: 'data', data: replay, offset: record.outputChars }));
    }
    if (record.exited) {
      ws.sendText(JSON.stringify({ type: 'exit', exitCode: record.exitCode ?? 0 }));
      ws.close(1000);
      return true;
    }
    record.wsSubscribers.add(ws);
    const canWrite = principal.kind === 'admin' || principal.share.role === 'collaborator';
    ws.onMessage((text) => {
      try {
        const msg = JSON.parse(text) as {
          type?: string;
          data?: string;
          cols?: number;
          rows?: number;
        };
        if (msg.type === 'ping') {
          ws.sendText(JSON.stringify({ type: 'pong' }));
          return;
        }
        if (!canWrite) return;
        if (msg.type === 'input' && typeof msg.data === 'string') {
          this.write(sessionId, msg.data);
        } else if (
          msg.type === 'resize' &&
          typeof msg.cols === 'number' &&
          typeof msg.rows === 'number'
        ) {
          this.resize(sessionId, msg.cols, msg.rows);
        }
      } catch {
        // Ignore malformed control frames.
      }
    });
    ws.onClose(() => {
      record.wsSubscribers.delete(ws);
    });
    return true;
  }

  getScrollback(id: string, maxChars = MAX_SCROLLBACK_CHARS): string | null {
    const record = this.sessions.get(id);
    if (!record) return null;
    return record.scrollback.slice(-maxChars);
  }

  async getCwd(id: string): Promise<string | null> {
    const record = this.sessions.get(id);
    if (!record || record.exited) return null;
    if (platform() === 'linux') {
      try {
        return await readlink(`/proc/${record.proc.pid}/cwd`);
      } catch {
        return record.cwd;
      }
    }
    if (platform() === 'darwin') {
      const lsofCwd = await new Promise<string | null>((resolveCwd) => {
        execFile(
          'lsof',
          ['-a', '-d', 'cwd', '-p', String(record.proc.pid), '-Fn'],
          { timeout: 2_000 },
          (err, stdout) => {
            if (err || !stdout) resolveCwd(null);
            else resolveCwd(parseLsofCwdOutput(stdout));
          },
        );
      });
      return lsofCwd ?? record.cwd;
    }
    return record.cwd;
  }

  checkCommand(command: string): Promise<{ ok: true; available: boolean; path?: string }> {
    const cleaned = command.trim();
    if (!cleaned || /[\s;&|<>`$()]/.test(cleaned)) {
      return Promise.resolve({ ok: true, available: false });
    }
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (platform() === 'win32') {
      const vpsBinDir = `${homedir()}/.pulse-vps-daemon/bin`;
      if (existsSync(vpsBinDir)) {
        env.PATH = env.PATH ? `${vpsBinDir};${env.PATH}` : vpsBinDir;
      }
      return new Promise((resolve) => {
        execFile('where', [cleaned], { timeout: 3_000, env }, (err, stdout) => {
          const found = stdout?.trim().split(/\r?\n/)[0]?.trim();
          if (err || !found) resolve({ ok: true, available: false });
          else resolve({ ok: true, available: true, path: found });
        });
      });
    }
    const augmentedPath = buildAugmentedPath(env.PATH);
    env.PATH = augmentedPath;

    const directHit = findExecutableInPath(cleaned, augmentedPath);
    if (directHit) {
      return Promise.resolve({ ok: true, available: true, path: directHit });
    }

    const shell = pickShell();
    const runProbe = (file: string, args: string[]): Promise<string | undefined> =>
      new Promise((resolve) => {
        execFile(file, args, { timeout: 3_000, env }, (err, stdout) => {
          const lines = (stdout ?? '')
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean);
          const found = lines[lines.length - 1];
          resolve(err || !found ? undefined : found);
        });
      });
    return (async () => {
      const fromLoginShell = await runProbe(shell, [
        '-lc',
        'command -v "$1" 2>/dev/null',
        '--',
        cleaned,
      ]);
      if (fromLoginShell) return { ok: true as const, available: true, path: fromLoginShell };
      const fromWhich = await runProbe('which', [cleaned]);
      if (fromWhich) return { ok: true as const, available: true, path: fromWhich };
      return { ok: true as const, available: false };
    })();
  }

  closeAll(): void {
    for (const id of [...this.sessions.keys()]) {
      this.kill(id);
    }
  }

  private async waitForShellReady(id: string, timeoutMs = 800): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const raw = this.getScrollback(id, 128);
      if (raw && raw.length > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
        return;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
    }
  }

  async handleHttp(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    principal: AuthPrincipal = { kind: 'admin' },
  ): Promise<boolean> {
    const pathname = url.pathname;

    if (req.method === 'GET' && pathname === '/v1/runtime/check-command') {
      const command = url.searchParams.get('command') ?? '';
      sendJson(res, 200, await this.checkCommand(command));
      return true;
    }

    if (req.method === 'POST' && pathname === '/v1/pty/spawn') {
      const body = await readJsonBody<{
        id: string;
        workspaceId?: string;
        cols?: number;
        rows?: number;
        cwd?: string;
        fallbackCwd?: string;
        env?: Record<string, string | undefined>;
      }>(req);
      const takeoverCmd = !this.sessions.has(body.id)
        ? sharedStructuredWorkerManager.prepareTakeover(body.id)
        : null;
      const result = await this.spawnOrReuse(body, principal);
      if (result.ok && takeoverCmd) {
        sharedStructuredWorkerManager.markTakeoverConsumed(body.id);
        if (!result.reused) {
          void this.waitForShellReady(body.id).then(() => this.write(body.id, takeoverCmd));
        }
      }
      const status = result.ok ? 200 : result.forbidden ? 403 : 400;
      sendJson(res, status, result);
      return true;
    }

    const ptyMatch = /^\/v1\/pty\/([^/]+)\/(stream|write|resize|kill|cwd|scrollback)$/.exec(
      pathname,
    );
    if (!ptyMatch) return false;

    const sessionId = decodeURIComponent(ptyMatch[1]);
    const action = ptyMatch[2];

    if (!this.canAccessSession(sessionId, principal)) {
      sendJson(res, 403, {
        ok: false,
        code: 'forbidden',
        error: 'Share token cannot access PTY session outside its workspace',
      });
      return true;
    }

    if (req.method === 'GET' && action === 'stream') {
      const includeScrollback = url.searchParams.get('scrollback') !== '0';
      const sinceRaw = url.searchParams.get('since');
      const since = sinceRaw !== null && /^\d+$/.test(sinceRaw) ? Number(sinceRaw) : undefined;
      this.attachStream(sessionId, req, res, includeScrollback, since);
      return true;
    }
    if (req.method === 'POST' && action === 'write') {
      const body = await readJsonBody<{
        data?: string;
        kind?: 'followup' | 'approval';
        worker?: { dispatchId: string; sessionId: string; startedAt: number; mode: string };
      }>(req);
      const identity = body.worker;
      const isApproval = body.kind === 'approval';
      const worker = this.reconcileDeadTerminal(sessionId);
      if (
        identity &&
        (!worker ||
          worker.dispatchId !== identity.dispatchId ||
          worker.sessionId !== identity.sessionId ||
          worker.startedAt !== identity.startedAt ||
          worker.mode !== identity.mode ||
          !this.canAccessSession(sessionId, principal) ||
          (worker.mode === 'terminal') !== this.sessions.has(sessionId))
      ) {
        sendJson(res, 409, { ok: false, code: 'worker_changed' });
        return true;
      }
      if (isApproval) {
        const ok =
          typeof body.data === 'string' &&
          this.write(sessionId, body.data, { kind: 'approval' });
        sendJson(res, ok ? 200 : 404, { ok });
        return true;
      }
      // Frame only identified chat submissions. Record the original text below,
      // and leave raw terminal keystrokes and permission responses alone.
      const data =
        identity && worker?.interactive && typeof body.data === 'string' && body.data.endsWith('\r')
          ? formatWorkerSubmission(worker.agentType, body.data.slice(0, -1), worker.state)
          : body.data;
      let ok = typeof data === 'string' && this.write(sessionId, data);
      if (ok && identity && worker?.interactive && body.data) {
        sharedStructuredWorkerManager.recordTerminalFollowUp(sessionId, body.data);
      }
      if (!ok && typeof body.data === 'string' && worker && !worker.interactive) {
        const trimmed = body.data.replace(/[\r\n]+$/, '').trim();
        ok = trimmed ? sharedStructuredWorkerManager.sendFollowUp(sessionId, trimmed).ok : true;
      }
      sendJson(res, ok ? 200 : 404, { ok });
      return true;
    }
    if (req.method === 'POST' && action === 'resize') {
      const body = await readJsonBody<{ cols?: number; rows?: number }>(req);
      const ok =
        typeof body.cols === 'number' &&
        typeof body.rows === 'number' &&
        this.resize(sessionId, body.cols, body.rows);
      sendJson(res, ok ? 200 : 404, { ok });
      return true;
    }
    if (req.method === 'POST' && action === 'kill') {
      const ptyKilled = this.kill(sessionId);
      const workerStopped = sharedStructuredWorkerManager.stop(sessionId);
      sendJson(res, 200, { ok: ptyKilled || workerStopped });
      return true;
    }
    if (req.method === 'GET' && action === 'cwd') {
      const record = this.sessions.get(sessionId);
      if (!record || record.exited) {
        sendJson(res, 404, { ok: false, alive: false, cwd: null, error: 'PTY session not found' });
        return true;
      }
      const cwd = await this.getCwd(sessionId);
      sendJson(res, 200, { ok: true, alive: true, cwd });
      return true;
    }
    if (req.method === 'GET' && action === 'scrollback') {
      this.reconcileDeadTerminal(sessionId);
      const maxChars = Number(url.searchParams.get('maxChars') ?? MAX_SCROLLBACK_CHARS);
      const ptyText = this.getScrollback(
        sessionId,
        Number.isFinite(maxChars) ? maxChars : MAX_SCROLLBACK_CHARS,
      );
      const text =
        sharedStructuredWorkerManager.getEncodedScrollback(sessionId, ptyText) ?? ptyText;
      if (text === null) sendJson(res, 404, { ok: false, error: 'PTY session not found' });
      else sendJson(res, 200, { ok: true, text });
      return true;
    }

    return false;
  }
}
