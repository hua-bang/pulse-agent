import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { platform } from 'node:os';
import { commonPosixBinDirs, mergePath } from '../shell-path';
import { withUtf8Locale } from './pty-locale';

export const defaultShell = () => {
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

const toStringEnv = (): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") env[key] = value;
  }
  return env;
};

export const buildPtyEnv = (): Record<string, string> => {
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

export const checkCommand = (command: string): { ok: boolean; available: boolean; path?: string; error?: string } => {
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
