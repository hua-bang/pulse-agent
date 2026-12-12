import { ipcMain } from "electron";
import * as pty from "node-pty";
import { createRequire } from "module";
import { platform, homedir } from "os";
import { execFile, execFileSync } from "child_process";
import { chmodSync, existsSync } from "fs";
import { readlink } from "fs/promises";
import { delimiter, dirname, join, resolve } from "path";
import { PtySessionLeaseRegistry } from "./session-lease";
import {
  addSessionSubscriber,
  clearSessionSubscribers,
  isBackendOwnedSession,
  markBackendOwnedSession,
  removeSessionSubscriber,
  sendSessionData,
  sendSessionExit,
} from "./session-subscribers";
import { commonPosixBinDirs, mergePath } from "../shell-path";
import { sharedStructuredWorkerManager } from "@pulse-coder/canvas-agent-tools";
import { withUtf8Locale } from "./pty-locale";
import type { RemotePtyAdapter } from "../remote/pty-bridge";

/** Session output held in memory; readers of terminal nodes prefer it to saved text. */
export { readSessionOutput } from "./session-output";
import { waitForSessionShellReady } from "./session-output";

const sessions = new Map<string, pty.IPty | RemotePtyAdapter>();
const isRemotePty = (proc: pty.IPty | RemotePtyAdapter): proc is RemotePtyAdapter =>
  "isRemote" in proc && proc.isRemote === true;
const sessionLeases = new PtySessionLeaseRegistry();
const nodeRequire = createRequire(import.meta.url);

/**
 * Main-process observers of PTY session lifecycle. Data and exit events are
 * forwarded only to the renderer webContents that spawned a session, so
 * anything the main process must see (agent-team output markers, exit
 * detection) would be lost whenever the window is closed or the node is
 * unmounted. Observers receive the same stream directly in main.
 */
export interface PtySessionInfo {
  id: string;
  workspaceId?: string;
  /** The PULSE_CANVAS_* env entries the session was spawned with. */
  env: Record<string, string>;
}

export interface PtyObserver {
  onSpawn?(info: PtySessionInfo): void;
  onData?(info: PtySessionInfo, data: string): void;
  onExit?(info: PtySessionInfo, exitCode: number): void;
}

const observers = new Set<PtyObserver>();
const sessionInfos = new Map<string, PtySessionInfo>();

export const registerPtyObserver = (observer: PtyObserver): (() => void) => {
  observers.add(observer);
  return () => observers.delete(observer);
};

const notifyObservers = (
  notify: (observer: PtyObserver) => void,
): void => {
  for (const observer of observers) {
    try {
      notify(observer);
    } catch {
      // Observers must never break the PTY pipeline.
    }
  }
};

const defaultShell = () => {
  if (platform() === "win32") return "powershell.exe";
  // process.env.SHELL may be unset when launched from macOS GUI / Finder
  const candidates = [
    process.env.SHELL,
    "/bin/zsh",
    "/bin/bash",
    "/usr/bin/zsh",
    "/usr/bin/bash",
  ];
  for (const s of candidates) {
    if (s && existsSync(s)) return s;
  }
  return "/bin/sh";
};

const shellQuote = (value: string): string =>
  `'${value.replace(/'/g, "'\\''")}'`;

let nodePtyHelperChecked = false;

const ensureNodePtySpawnHelperExecutable = (): void => {
  if (nodePtyHelperChecked || platform() === "win32") return;
  nodePtyHelperChecked = true;

  try {
    const unixTerminalPath = nodeRequire.resolve("node-pty/lib/unixTerminal");
    const packageRoot = resolve(dirname(unixTerminalPath), "..");
    const helperCandidates = [
      join(packageRoot, "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper"),
      join(packageRoot, "build", "Release", "spawn-helper"),
      join(packageRoot, "build", "Debug", "spawn-helper"),
    ];

    for (const helperPath of helperCandidates) {
      if (!existsSync(helperPath)) continue;
      try {
        chmodSync(helperPath, 0o755);
      } catch {
        // Best effort: node-pty will surface the spawn error if this is still unusable.
      }
    }
  } catch {
    // If resolution fails, keep the PTY startup path unchanged.
  }
};

const toStringEnv = (): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") env[key] = value;
  }
  return env;
};

const buildPtyEnv = (): Record<string, string> => {
  const env = toStringEnv();
  if (platform() === "win32") return env;
  // Shares one bin-dir list with the startup PATH repair, so a command the
  // agent's bash can find is also findable in a terminal node, and vice versa.
  env.PATH = mergePath(env.PATH, commonPosixBinDirs());
  return withUtf8Locale(env, platform());
};

const COMMAND_LOOKUP_MARKER = "__PULSE_CANVAS_COMMAND_PATH__:";

const parseLookupPath = (output: string): string | undefined => {
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith(COMMAND_LOOKUP_MARKER)) continue;
    const path = trimmed.slice(COMMAND_LOOKUP_MARKER.length).trim();
    if (path) return path;
  }
  return undefined;
};

const commandLookupScript = (command: string): string => [
  `__pulse_canvas_cmd=${shellQuote(command)}`,
  `__pulse_canvas_path=$(command -v "$__pulse_canvas_cmd" 2>/dev/null || true)`,
  `printf '${COMMAND_LOOKUP_MARKER}%s\\n' "$__pulse_canvas_path"`,
].join("; ");

const checkCommand = (command: string): { ok: boolean; available: boolean; path?: string; error?: string } => {
  const trimmed = command.trim();
  if (!trimmed) return { ok: false, available: false, error: "command is required" };
  const env = buildPtyEnv();
  const errors: string[] = [];
  try {
    if (platform() === "win32") {
      const output = execFileSync("where", [trimmed], { encoding: "utf8", timeout: 3000, env });
      const path = output.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
      return { ok: true, available: Boolean(path), path };
    }

    const shell = defaultShell();
    const script = commandLookupScript(trimmed);
    const attempts = [
      ["-lc", script],
      ["-ic", script],
    ];

    for (const args of attempts) {
      try {
        const output = execFileSync(shell, args, {
          encoding: "utf8",
          timeout: 3000,
          env,
        });
        const path = parseLookupPath(output);
        if (path) return { ok: true, available: true, path };
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }

    return { ok: true, available: false };
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }
  return {
    ok: true,
    available: false,
    error: errors.find(Boolean),
  };
};

// Must stay async: this runs every couple of seconds per terminal node on
// the main-process event loop that serves all IPC — a synchronous child
// process here stalls the whole app (see docs/performance-analysis-*.md, E1).
const getCwd = async (pid: number): Promise<string | null> => {
  try {
    if (platform() === "darwin") {
      const out = await new Promise<string>((resolvePromise, rejectPromise) => {
        execFile(
          "lsof",
          ["-a", "-d", "cwd", "-p", String(pid), "-Fn"],
          { encoding: "utf-8", timeout: 2000 },
          (err, stdout) => (err ? rejectPromise(err) : resolvePromise(stdout)),
        );
      });
      const match = out.match(/\nn(.+)/);
      return match ? match[1] : null;
    }
    if (platform() === "linux") {
      const out = await readlink(`/proc/${pid}/cwd`);
      return out.trim() || null;
    }
    return null;
  } catch {
    return null;
  }
};

export interface SpawnPtyOptions {
  id: string;
  cols?: number;
  rows?: number;
  cwd?: string;
  workspaceId?: string;
  env?: Record<string, string | undefined>;
}

async function spawnPtyInternal(
  payload: SpawnPtyOptions,
  sender?: Electron.WebContents,
  backendOwned = false,
): Promise<{ ok: true; pid?: number; reused: boolean; leaseId?: string } | { ok: false; error: string }> {
  const { id, cols = 80, rows = 24, cwd, workspaceId } = payload;
  const leaseId = sender ? sessionLeases.claim(id) : undefined;
  if (sender) addSessionSubscriber(id, sender);
  if (backendOwned) markBackendOwnedSession(id);
  if (sessions.has(id)) return { ok: true, reused: true, leaseId };
  intentionalShutdown = false;

  try {
    const spawnEnv: Record<string, string> = buildPtyEnv();
    const canvasEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(payload.env ?? {})) {
      if (!/^PULSE_CANVAS_[A-Z0-9_]+$/.test(key)) continue;
      if (typeof value === "string" && value.length > 0) {
        spawnEnv[key] = value;
        canvasEnv[key] = value;
      }
    }
    if (workspaceId) {
      spawnEnv.PULSE_CANVAS_WORKSPACE_ID = workspaceId;
      canvasEnv.PULSE_CANVAS_WORKSPACE_ID = workspaceId;
    }
    const hasRemoteCfg = existsSync(process.env.PULSE_CANVAS_REMOTE_CONFIG?.trim() || join(homedir(), ".pulse-coder", "canvas", "remote-workspaces.json"));
    const hasLocalHost = !hasRemoteCfg && existsSync(join(homedir(), ".pulse-coder", "local-host.json"));
    const remoteSpawn = workspaceId && (hasRemoteCfg || hasLocalHost)
      ? await (await import("../remote/pty-bridge")).trySpawnRemotePty({ id, cols, rows, cwd, workspaceId, env: canvasEnv })
      : null;
    let proc: pty.IPty | RemotePtyAdapter;
    let reusedRemote = false;
    if (remoteSpawn) {
      if (!remoteSpawn.ok) {
        if (leaseId) sessionLeases.release(id, leaseId);
        return { ok: false, error: remoteSpawn.error };
      }
      proc = remoteSpawn.adapter;
      reusedRemote = remoteSpawn.reused;
    } else {
      ensureNodePtySpawnHelperExecutable();
      proc = pty.spawn(defaultShell(), [], {
        name: "xterm-256color",
        cols,
        rows,
        cwd: cwd && existsSync(cwd) ? cwd : homedir(),
        env: spawnEnv,
      });
    }

    sessions.set(id, proc);
    const info: PtySessionInfo = { id, workspaceId, env: canvasEnv };
    sessionInfos.set(id, info);
    notifyObservers((observer) => observer.onSpawn?.(info));

    proc.onData((data: string) => {
      if (sessions.get(id) !== proc) return;
      sendSessionData(id, data);
      notifyObservers((observer) => observer.onData?.(info, data));
    });

    proc.onExit(({ exitCode }) => {
      if (sessions.get(id) !== proc) return;
      sessions.delete(id);
      sessionInfos.delete(id);
      sessionLeases.release(id);
      sharedStructuredWorkerManager.markTerminalExited(id, exitCode);
      sendSessionExit(id, exitCode);
      notifyObservers((observer) => observer.onExit?.(info, exitCode));
    });

    return { ok: true, pid: proc.pid, reused: reusedRemote, leaseId };
  } catch (err) {
    if (leaseId) sessionLeases.release(id, leaseId);
    return { ok: false, error: String(err) };
  }
}

export const spawnBackendSession = (payload: SpawnPtyOptions) =>
  spawnPtyInternal(payload, undefined, true);

export const setupPtyIpc = () => {
  ipcMain.handle("pty:spawn", async (_event, payload: SpawnPtyOptions) => {
    const isWorker = sharedStructuredWorkerManager.has(payload.id);
    const takeoverCmd = !sessions.has(payload.id) ? sharedStructuredWorkerManager.prepareTakeover(payload.id) : null;
    const res = await spawnPtyInternal(payload, _event.sender, Boolean(takeoverCmd || isWorker));
    if (res.ok && takeoverCmd) {
      sharedStructuredWorkerManager.markTakeoverConsumed(payload.id);
      if (!res.reused) void waitForSessionShellReady(payload.id).then(() => writeToSession(payload.id, takeoverCmd));
    }
    return res;
  });

  ipcMain.handle("pty:getCwd", async (_event, payload: { id: string; workspaceId?: string }) => {
    const proc = sessions.get(payload.id);
    if (proc) {
      const cwd = isRemotePty(proc) ? await proc.getCwd() : await getCwd(proc.pid);
      return { ok: true, cwd };
    }
    if (payload.workspaceId) {
      const { tryGetRemotePtyCwd } = await import("../remote/pty-bridge");
      const cwd = await tryGetRemotePtyCwd(payload.workspaceId, payload.id);
      if (cwd) return { ok: true, cwd };
    }
    return { ok: false, error: "session not found" };
  });

  ipcMain.handle("pty:checkCommand", (_event, payload: { command: string }) =>
    checkCommand(payload.command),
  );

  ipcMain.on("pty:write", (_event, payload: { id: string; data: string }) => {
    const proc = sessions.get(payload.id);
    if (proc) {
      proc.write(payload.data);
      sharedStructuredWorkerManager.markTerminalInput(payload.id, payload.data);
      return;
    }
    if (sharedStructuredWorkerManager.has(payload.id)) {
      const trimmed = payload.data.replace(/[\r\n]+$/, '').trim();
      if (trimmed) sharedStructuredWorkerManager.sendFollowUp(payload.id, trimmed);
    }
  });

  ipcMain.on("pty:resize", (_event, payload: { id: string; cols: number; rows: number }) => {
    try {
      sessions.get(payload.id)?.resize(payload.cols, payload.rows);
    } catch { /* ignore resize errors on dead pty */ }
  });

  ipcMain.on("pty:kill", (_event, payload: { id: string; leaseId?: string }) => {
    if (!sessions.has(payload.id) && !payload.leaseId && sharedStructuredWorkerManager.has(payload.id)) {
      sharedStructuredWorkerManager.stop(payload.id);
      return;
    }
    if (!sessionLeases.release(payload.id, payload.leaseId)) return;
    if (payload.leaseId && isBackendOwnedSession(payload.id)) {
      removeSessionSubscriber(payload.id, _event.sender);
      return;
    }
    const proc = sessions.get(payload.id);
    try {
      if (proc && isRemotePty(proc) && payload.leaseId) proc.detach();
      else {
        proc?.kill();
        if (!payload.leaseId) sharedStructuredWorkerManager.stop(payload.id);
      }
    } catch { /* process already exited */ }
    sessions.delete(payload.id);
    sessionInfos.delete(payload.id);
    clearSessionSubscribers(payload.id);
  });
};

// Set while the app itself is tearing PTYs down (window-all-closed, quit).
// Observers use this to tell an intentional shutdown apart from a crash —
// without it, closing the window on macOS (app stays alive) mass-reports
// every team agent as died-mid-task. Cleared when the next session spawns.
let intentionalShutdown = false;

export const isIntentionalPtyShutdown = (): boolean => intentionalShutdown;

export const killAllPty = () => {
  intentionalShutdown = true;
  for (const [id, proc] of sessions) {
    try {
      if (isRemotePty(proc)) proc.detach();
      else proc.kill();
    } catch {
      // ignore
    }
    sessions.delete(id);
    sessionLeases.release(id);
  }
};

// --- Exec API for MCP harness ---

/**
 * Execute a command in an existing PTY session and collect output.
 * Uses a unique marker to delimit command output from the scrollback.
 */
export function execInSession(
  sessionId: string,
  command: string,
  opts?: { timeout?: number }
): Promise<{ ok: boolean; output?: string; error?: string }> {
  const proc = sessions.get(sessionId);
  if (!proc) {
    return Promise.resolve({ ok: false, error: `PTY session not found: ${sessionId}` });
  }

  const timeout = opts?.timeout ?? 30_000;
  const marker = `__HARNESS_${Date.now()}_${Math.random().toString(36).slice(2, 8)}__`;
  const endMarker = `__HARNESS_END_${marker}__`;

  return new Promise((resolve) => {
    let output = '';
    let capturing = false;
    let resolved = false;

    const cleanup = () => {
      disposable.dispose();
      clearTimeout(timer);
    };

    const finish = (result: { ok: boolean; output?: string; error?: string }) => {
      if (resolved) return;
      resolved = true;
      cleanup();
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({ ok: true, output: output.trim() });
    }, timeout);

    const disposable = proc.onData((data: string) => {
      if (resolved) return;

      // Start capturing after we see our start marker
      if (!capturing) {
        const markerIdx = data.indexOf(marker);
        if (markerIdx !== -1) {
          capturing = true;
          // Capture everything after the marker line
          const afterMarker = data.slice(markerIdx + marker.length);
          const newlineIdx = afterMarker.indexOf('\n');
          if (newlineIdx !== -1) {
            output += afterMarker.slice(newlineIdx + 1);
          }
        }
      } else {
        output += data;
      }

      // Check for end marker
      if (capturing && output.includes(endMarker)) {
        const endIdx = output.indexOf(endMarker);
        // Get output before the echo command for end marker
        // The end marker echo command itself shows up, so trim it
        let finalOutput = output.slice(0, endIdx);
        // Remove the trailing echo command line (e.g. "echo __HARNESS_END_...__\r\n")
        const lastNewline = finalOutput.lastIndexOf('\n');
        if (lastNewline !== -1) {
          const lastLine = finalOutput.slice(lastNewline + 1);
          if (lastLine.includes('echo') && lastLine.includes(endMarker.slice(0, 20))) {
            finalOutput = finalOutput.slice(0, lastNewline);
          }
        }
        finish({ ok: true, output: finalOutput.trim() });
      }
    });

    // Write: echo start marker, run command, echo end marker
    proc.write(`echo ${marker}\r`);
    proc.write(`${command}\r`);
    proc.write(`echo ${endMarker}\r`);
  });
}

/** Check if a PTY session exists */
export function hasSession(sessionId: string): boolean {
  return sessions.has(sessionId);
}

/**
 * Write raw data to an existing PTY session (as if the user typed it).
 * Does NOT capture output — for command+output capture use execInSession.
 * Returns false if the session does not exist.
 */
export function writeToSession(sessionId: string, data: string): boolean {
  const proc = sessions.get(sessionId);
  if (!proc) return false;
  proc.write(data);
  return true;
}

/** Kill a PTY session by id. Returns false if the session does not exist. */
export function killSession(sessionId: string): boolean {
  const proc = sessions.get(sessionId);
  if (!proc) return false;
  try {
    proc.kill();
  } finally {
    sessions.delete(sessionId);
    sessionLeases.release(sessionId);
  }
  return true;
}
