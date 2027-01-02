import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  formatCodexBindingComment,
  getWorkerCliCommand,
  type WorkerAgentType,
  type WorkerLiveState,
} from './worker-dispatch.js';

export interface WorkerHookToolEvent {
  toolId?: string;
  phase: 'start' | 'end';
  toolName: string;
  detail?: string;
  error?: string;
}

export interface WorkerHookStatusEvent {
  dispatchId: string;
  ptySessionId: string;
  state: WorkerLiveState;
  ts: number;
  cliSessionId?: string;
  codexSessionId?: string;
  transcriptPath?: string;
  attentionPrompt?: string;
  summaryLine?: string;
  reply?: string;
  prompt?: string;
  turnId?: string;
  toolEvent?: WorkerHookToolEvent;
}

export interface PreparedWorkerPtyHooks {
  claudeSettingsFile?: string;
  codexNotifyCommand?: string[];
  agyHookScript?: string;
  env?: Record<string, string>;
  stateFile: string;
  toolsFile?: string;
}

const DEFAULT_HOOK_DIR = join(tmpdir(), 'pulse-worker-hooks');
const SAFE_ID_RE = /^[a-zA-Z0-9._:-]+$/;

function sanitizeId(value: string): string {
  return SAFE_ID_RE.test(value) ? value.replace(/[^a-zA-Z0-9._-]/g, '_') : 'worker';
}

function ensureHookDir(hookDir = DEFAULT_HOOK_DIR): string {
  if (!existsSync(hookDir)) {
    mkdirSync(hookDir, { recursive: true });
  }
  return hookDir;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Positionally read newly appended newline-terminated UTF-8 lines starting at
 * `prevOffset` without re-reading the entire file from byte 0.
 */
export function readAppendedFileLines(
  filePath: string,
  prevOffset: number,
): { lines: string[]; nextOffset: number } | null {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, 'r');
    const { size } = fstatSync(fd);
    const start = size < prevOffset ? 0 : prevOffset;
    if (size <= start) return null;
    const toRead = size - start;
    const buf = Buffer.allocUnsafe(toRead);
    let totalRead = 0;
    while (totalRead < toRead) {
      const bytes = readSync(fd, buf, totalRead, toRead - totalRead, start + totalRead);
      if (bytes <= 0) break;
      totalRead += bytes;
    }
    if (totalRead === 0) return null;
    const slice = buf.subarray(0, totalRead);
    const lastNewlineIdx = slice.lastIndexOf(0x0a);
    if (lastNewlineIdx < 0) return null;
    const chunk = slice.subarray(0, lastNewlineIdx).toString('utf-8');
    return {
      lines: chunk.split('\n'),
      nextOffset: start + lastNewlineIdx + 1,
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

const PULSE_AGY_WORKER_HOOK_NAME = 'pulse-canvas-worker-hook';
const AGY_HOOK_SCRIPT_ENV = 'PULSE_WORKER_AGY_HOOK_SCRIPT';
const AGY_NODE_BIN_ENV = 'PULSE_WORKER_NODE_BIN';

const INLINE_TOOL_DETAIL_HELPER = `
function summarizeToolDetail(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return '';
  for (const key of ['command', 'CommandLine', 'file_path', 'path', 'Path', 'TargetFile', 'AbsolutePath', 'pattern', 'Query', 'query', 'url', 'Url']) {
    if (typeof args[key] === 'string' && args[key].trim()) {
      return args[key].trim().replace(/\\s+/g, ' ').slice(0, 160);
    }
  }
  for (const val of Object.values(args)) {
    if (typeof val === 'string' && val.trim()) {
      return val.trim().replace(/\\s+/g, ' ').slice(0, 120);
    }
  }
  return '';
}
`.trim();

/**
 * Ensures an env-gated worker lifecycle hook exists in AGY's global
 * `~/.gemini/config/hooks.json`. Completely inert (0ms no-op) unless
 * `PULSE_WORKER_AGY_HOOK_SCRIPT` is set by Pulse Canvas. Preserves all
 * other user hooks and respects explicit `"enabled": false`.
 */
export function ensureAgyWorkerHook(
  hooksPath = process.env.AGY_HOOKS_PATH?.trim() || join(homedir(), '.gemini', 'config', 'hooks.json'),
): boolean {
  if (process.platform === 'win32') return false;
  const cmd =
    `if [ -n "$${AGY_HOOK_SCRIPT_ENV}" ] && [ -f "$${AGY_HOOK_SCRIPT_ENV}" ]; then ` +
    `ELECTRON_RUN_AS_NODE=1 "\${${AGY_NODE_BIN_ENV}:-node}" "$${AGY_HOOK_SCRIPT_ENV}" 2>/dev/null || printf '{}'; ` +
    `else cat >/dev/null; printf '{}'; fi`;
  const handler = { type: 'command', command: cmd, timeout: 10 };
  const desired = {
    SessionStart: [handler],
    PreInvocation: [handler],
    Stop: [handler],
    PreToolUse: [{ matcher: '*', hooks: [handler] }],
    PostToolUse: [{ matcher: '*', hooks: [handler] }],
  };
  try {
    let existing: Record<string, unknown> = {};
    if (existsSync(hooksPath)) {
      const raw = readFileSync(hooksPath, 'utf-8').trim();
      if (raw) {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
        existing = parsed as Record<string, unknown>;
      }
    }
    const current = existing[PULSE_AGY_WORKER_HOOK_NAME];
    if (current && typeof current === 'object' && !Array.isArray(current) && (current as Record<string, unknown>).enabled === false) {
      return false;
    }
    if (JSON.stringify(current) === JSON.stringify(desired)) return true;
    const dir = join(hooksPath, '..');
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = `${hooksPath}.pulse-tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify({ ...existing, [PULSE_AGY_WORKER_HOOK_NAME]: desired }, null, 2)}\n`, 'utf-8');
    renameSync(tmp, hooksPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Prepare zero-config-pollution, turn-level PTY status hooks for Claude Code
 * (`--settings <tmp>`), Codex (`-c notify=[...]`), or AGY (env-gated hook).
 * Never modifies `~/.claude/settings.json` or `~/.codex/config.toml`.
 */
export function prepareWorkerPtyHooks(
  agentType: WorkerAgentType,
  dispatchId: string,
  ptySessionId: string,
  hookDir = DEFAULT_HOOK_DIR,
  includeReply = false,
  initialPrompt?: string,
): PreparedWorkerPtyHooks {
  const dir = ensureHookDir(hookDir);
  const safeId = sanitizeId(dispatchId);
  const stateFile = join(dir, `${safeId}.state.json`);
  const toolsFile = join(dir, `${safeId}.tools.jsonl`);

  if (agentType === 'claude-code') {
    const settingsFile = join(dir, `${safeId}.claude-settings.json`);
    const stopScript = join(dir, `${safeId}.claude-stop.mjs`);
    writeFileSync(stopScript, [
      "import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';",
      ...(includeReply ? [INLINE_TOOL_DETAIL_HELPER] : []),
      "const payload = JSON.parse(readFileSync(0, 'utf8') || '{}');",
      "const ev = payload.hook_event_name;",
      "const transcriptPath = typeof payload.transcript_path === 'string' && payload.transcript_path ? payload.transcript_path : undefined;",
      `const base = ${JSON.stringify({ dispatchId, ptySessionId })};`,
      ...(includeReply
        ? [
            "if (ev === 'PreToolUse' || ev === 'PostToolUse') {",
            "  const toolName = typeof payload.tool_name === 'string' ? payload.tool_name : 'tool';",
            "  const toolId = typeof payload.tool_use_id === 'string' ? payload.tool_use_id : undefined;",
            "  const detail = summarizeToolDetail(payload.tool_input);",
            "  const err = ev === 'PostToolUse' && typeof payload.error === 'string' && payload.error.trim() ? payload.error.trim().slice(0, 200) : undefined;",
            "  const rec = { ...base, state: 'running', ts: Date.now(), ...(transcriptPath ? { transcriptPath } : {}), toolEvent: { ...(toolId ? { toolId } : {}), phase: ev === 'PreToolUse' ? 'start' : 'end', toolName, ...(detail ? { detail } : {}), ...(err ? { error: err } : {}) } };",
            `  appendFileSync(${JSON.stringify(toolsFile)}, JSON.stringify(rec) + '\\n', { mode: 0o600 });`,
            "  process.exit(0);",
            "}",
          ]
        : []),
      "const submitted = ev === 'UserPromptSubmit';",
      "const isNotification = ev === 'Notification';",
      "const isFailure = ev === 'StopFailure';",
      "const state = submitted ? 'running' : isNotification ? 'needs_attention' : isFailure ? 'error' : 'idle';",
      `const includeReply = ${JSON.stringify(includeReply)};`,
      "const prompt = includeReply && submitted && typeof payload.prompt === 'string' ? payload.prompt.slice(0, 4096) : '';",
      "const reply = includeReply && state === 'idle' && typeof payload.last_assistant_message === 'string' ? payload.last_assistant_message.slice(0, 8192) : '';",
      "const attentionPrompt = isNotification ? ((typeof payload.message === 'string' && payload.message.trim()) || (typeof payload.title === 'string' && payload.title.trim()) || '').slice(0, 400) : '';",
      "const errText = isFailure ? ((typeof payload.error === 'string' && payload.error.trim()) || (typeof payload.message === 'string' && payload.message.trim()) || (typeof payload.last_assistant_message === 'string' && payload.last_assistant_message.trim()) || '').slice(0, 240) : '';",
      "const summaryLine = (attentionPrompt || errText || reply).slice(0, 120);",
      "const out = { ...base, state, ts: Date.now(), ...(transcriptPath ? { transcriptPath } : {}), ...(attentionPrompt ? { attentionPrompt } : {}), ...(includeReply ? { prompt, reply } : {}), ...(summaryLine ? { summaryLine } : {}) };",
      `const dest = ${JSON.stringify(stateFile)};`,
      // fs.watch can coalesce a quick submit and stop/notification. Preserve that submit
      // and transcriptPath only for the same live CLI session, never from an earlier completion.
      "out.sessionId = payload.session_id;",
      "if (!submitted && out.sessionId) {",
      "  try {",
      "    const prev = JSON.parse(readFileSync(dest, 'utf8'));",
      "    if (prev.dispatchId === out.dispatchId && prev.ptySessionId === out.ptySessionId && prev.sessionId === out.sessionId) {",
      "      if (!out.transcriptPath && typeof prev.transcriptPath === 'string' && prev.transcriptPath) {",
      "        out.transcriptPath = prev.transcriptPath;",
      "      }",
      "      if (includeReply && prev.state === 'running' && typeof prev.prompt === 'string' && prev.prompt) {",
      "        out.prompt = prev.prompt;",
      "      }",
      "    }",
      "  } catch {}",
      "}",
      "const tmp = dest + '.' + process.pid;",
      "writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 });",
      'renameSync(tmp, dest);',
    ].join('\n'), { mode: 0o600 });
    const claudeHookCmd = `ELECTRON_RUN_AS_NODE=1 ${shellQuote(process.execPath)} ${shellQuote(stopScript)}`;
    const makeHook = (asyncMode: boolean) => [
      {
        hooks: [
          {
            type: 'command',
            command: claudeHookCmd,
            async: asyncMode,
          },
        ],
      },
    ];
    const toolHookGroup = includeReply
      ? [{ matcher: '.*', hooks: [{ type: 'command', command: claudeHookCmd, async: true }] }]
      : undefined;
    const settings = {
      hooks: {
        UserPromptSubmit: makeHook(false),
        ...(toolHookGroup ? { PreToolUse: toolHookGroup, PostToolUse: toolHookGroup } : {}),
        Notification: [
          {
            matcher: 'permission_prompt|elicitation_dialog',
            hooks: [
              {
                type: 'command',
                command: claudeHookCmd,
                async: false,
              },
            ],
          },
        ],
        Stop: makeHook(false),
        StopFailure: makeHook(false),
      },
    };
    const tmp = `${settingsFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(settings), 'utf-8');
    renameSync(tmp, settingsFile);
    return { claudeSettingsFile: settingsFile, stateFile, ...(includeReply ? { toolsFile } : {}) };
  }

  if (agentType === 'agy') {
    const agyHookScript = join(dir, `${safeId}.agy-hook.mjs`);
    writeFileSync(agyHookScript, [
      "import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';",
      ...(includeReply ? [INLINE_TOOL_DETAIL_HELPER] : []),
      ...(includeReply
        ? [
            "function extractLastReply(transcriptPath) {",
            "  if (typeof transcriptPath !== 'string' || !transcriptPath || !existsSync(transcriptPath)) return '';",
            "  try {",
            "    const lines = readFileSync(transcriptPath, 'utf8').trim().split('\\n');",
            "    for (let i = lines.length - 1; i >= 0; i--) {",
            "      if (!lines[i]) continue;",
            "      try {",
            "        const row = JSON.parse(lines[i]);",
            "        if (row && row.source === 'MODEL' && row.type === 'PLANNER_RESPONSE' && typeof row.content === 'string' && row.content.trim()) {",
            "          return row.content.trim().slice(0, 8192);",
            "        }",
            "      } catch {}",
            "    }",
            "  } catch {}",
            "  return '';",
            "}",
          ]
        : []),
      `const base = ${JSON.stringify({ dispatchId, ptySessionId })};`,
      `const dest = ${JSON.stringify(stateFile)};`,
      `const toolsDest = ${JSON.stringify(toolsFile)};`,
      `const includeReply = ${JSON.stringify(includeReply)};`,
      "try {",
      "  const payload = JSON.parse(readFileSync(0, 'utf8') || '{}');",
      "  const ev = payload.hookEventName;",
      "  const transcriptPath = typeof payload.transcriptPath === 'string' && payload.transcriptPath ? payload.transcriptPath : undefined;",
      "  const cliSessionId = (typeof payload.conversationId === 'string' && payload.conversationId) || (typeof payload.sessionId === 'string' && payload.sessionId) || undefined;",
      "  if (includeReply && (ev === 'PreToolUse' || ev === 'PostToolUse')) {",
      "    const tc = payload.toolCall || {};",
      "    const toolName = typeof tc.name === 'string' && tc.name ? tc.name : 'tool';",
      "    const toolId = typeof tc.id === 'string' ? tc.id : undefined;",
      "    const detail = summarizeToolDetail(tc.args);",
      "    const err = ev === 'PostToolUse' && typeof payload.error === 'string' && payload.error.trim() ? payload.error.trim().slice(0, 200) : undefined;",
      "    const rec = { ...base, state: 'running', ts: Date.now(), ...(cliSessionId ? { cliSessionId } : {}), ...(transcriptPath ? { transcriptPath } : {}), toolEvent: { ...(toolId ? { toolId } : {}), phase: ev === 'PreToolUse' ? 'start' : 'end', toolName, ...(detail ? { detail } : {}), ...(err ? { error: err } : {}) } };",
      "    appendFileSync(toolsDest, JSON.stringify(rec) + '\\n', { mode: 0o600 });",
      "  } else if (ev === 'SessionStart' || (ev === 'PreInvocation' && Number(payload.invocationNum ?? 0) === 0)) {",
      "    const prompt = includeReply && typeof payload.lastUserInput === 'string' ? payload.lastUserInput.slice(0, 4096) : '';",
      "    const out = { ...base, state: 'running', ts: Date.now(), ...(cliSessionId ? { cliSessionId } : {}), ...(transcriptPath ? { transcriptPath } : {}), ...(includeReply && prompt ? { prompt } : {}) };",
      "    const tmp = dest + '.' + process.pid;",
      "    writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 });",
      "    renameSync(tmp, dest);",
      "  } else if (ev === 'Stop') {",
      "    const isErr = payload.terminationReason === 'ERROR';",
      "    const prompt = includeReply && typeof payload.lastUserInput === 'string' ? payload.lastUserInput.slice(0, 4096) : '';",
      "    const reply = includeReply ? extractLastReply(payload.transcriptPath) : '';",
      "    const errText = isErr && typeof payload.error === 'string' ? payload.error.slice(0, 240) : '';",
      "    const summaryLine = (errText || reply).slice(0, 120);",
      "    const out = { ...base, state: isErr ? 'error' : 'idle', ts: Date.now(), ...(cliSessionId ? { cliSessionId } : {}), ...(transcriptPath ? { transcriptPath } : {}), ...(includeReply ? { prompt, reply } : {}), ...(summaryLine ? { summaryLine } : {}) };",
      "    const tmp = dest + '.' + process.pid;",
      "    writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 });",
      "    renameSync(tmp, dest);",
      "  }",
      "} catch {}",
      "process.stdout.write('{}');",
    ].join('\n'), { mode: 0o600 });
    return {
      agyHookScript,
      env: {
        [AGY_HOOK_SCRIPT_ENV]: agyHookScript,
        [AGY_NODE_BIN_ENV]: process.execPath,
      },
      stateFile,
      ...(includeReply ? { toolsFile } : {}),
    };
  }

  // Codex invokes `notify` with one JSON argument on `agent-turn-complete`.
  const notifyScript = join(dir, `${safeId}.codex-notify.mjs`);
  const expectedPrompt = initialPrompt && createHash('sha256').update(initialPrompt.trim()).digest('hex');
  const scriptBody = [
    "import { renameSync, writeFileSync } from 'node:fs';",
    // Codex may send auxiliary title-generation events via the same notify
    // command. Filter before writing so they cannot overwrite a real turn.
    ...(expectedPrompt ? [
      "import { createHash } from 'node:crypto';",
      "import { readFileSync } from 'node:fs';",
    ] : []),
    'const raw = process.argv[2] || "{}";',
    'let payload = {};',
    'try { payload = JSON.parse(raw); } catch {}',
    'const msg = typeof payload["last-assistant-message"] === "string" ? payload["last-assistant-message"].split("\\n")[0].trim().slice(0, 120) : "";',
    'const threadId = typeof payload["thread-id"] === "string" ? payload["thread-id"] : undefined;',
    ...(expectedPrompt ? [
      'const first = payload["input-messages"]?.[0];',
      'let bound;',
      `try { bound = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, 'utf8')).codexSessionId; } catch {}`,
      'if (!threadId || payload.type !== "agent-turn-complete") process.exit(0);',
      'if (bound ? bound !== threadId : typeof first !== "string" ||',
      `    createHash("sha256").update(first.trim()).digest("hex") !== "${expectedPrompt}") process.exit(0);`,
    ] : []),
    `const out = { dispatchId: ${JSON.stringify(dispatchId)}, ptySessionId: ${JSON.stringify(ptySessionId)}, state: 'idle', ts: Date.now(), ...(threadId ? { codexSessionId: threadId } : {}), ...(msg ? { summaryLine: msg } : {}) };`,
    ...(includeReply ? [
      'const prompts = payload["input-messages"];',
      'if (Array.isArray(prompts) && typeof prompts.at(-1) === "string") out.prompt = prompts.at(-1).slice(0, 4096);',
      'if (typeof payload["turn-id"] === "string") out.turnId = payload["turn-id"];',
      'if (typeof payload["last-assistant-message"] === "string") out.reply = payload["last-assistant-message"].slice(0, 8192);',
    ] : []),
    `const tmp = ${JSON.stringify(`${stateFile}.tmp`)} + process.pid;`,
    `try { writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 }); renameSync(tmp, ${JSON.stringify(stateFile)}); } catch {}`,
  ].join('\n');
  const tmp = `${notifyScript}.tmp`;
  writeFileSync(tmp, scriptBody, 'utf-8');
  renameSync(tmp, notifyScript);
  return {
    codexNotifyCommand: ['env', 'ELECTRON_RUN_AS_NODE=1', process.execPath, notifyScript],
    stateFile,
  };
}

function isManagedCanvasWorkspaceDir(cwd?: string, homeDir = homedir()): string | null {
  if (!cwd) return null;
  const managedRoot = join(homeDir, '.pulse-coder', 'canvas').replace(/\/+$/, '');
  const normalizedCwd = cwd.replace(/\/+$/, '');
  if (normalizedCwd !== managedRoot && !normalizedCwd.startsWith(`${managedRoot}/`)) {
    return null;
  }
  return normalizedCwd;
}

/**
 * Pre-trust Pulse Canvas's own managed workspace directories (`~/.pulse-coder/canvas/<ws>`)
 * in `~/.claude.json` so interactive Claude Code workers do not stall or abort on the
 * "Trust this folder?" modal. Never touches directories outside `~/.pulse-coder/canvas/`.
 */
export function ensureManagedWorkspaceTrustedForClaude(
  cwd?: string,
  homeDir = homedir(),
): boolean {
  const normalizedCwd = isManagedCanvasWorkspaceDir(cwd, homeDir);
  if (!normalizedCwd) return false;
  const claudeConfigPath = join(homeDir, '.claude.json');
  try {
    let config: Record<string, unknown> = {};
    if (existsSync(claudeConfigPath)) {
      const raw = readFileSync(claudeConfigPath, 'utf-8').trim();
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          config = parsed as Record<string, unknown>;
        }
      }
    }
    const projects =
      config.projects && typeof config.projects === 'object' && !Array.isArray(config.projects)
        ? (config.projects as Record<string, Record<string, unknown>>)
        : {};
    if (projects[normalizedCwd]?.hasTrustDialogAccepted === true) {
      return false;
    }
    projects[normalizedCwd] = {
      ...(projects[normalizedCwd] ?? {}),
      hasTrustDialogAccepted: true,
    };
    config.projects = projects;
    const tmp = `${claudeConfigPath}.pulse-tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(config, null, 2), { mode: 0o600 });
    renameSync(tmp, claudeConfigPath);
    return true;
  } catch {
    return false;
  }
}

const COMMON_RESERVED_INTERACTIVE_FLAGS = new Set([
  '--',
  '--settings',
  '--session-id',
  '--resume',
  '-r',
  '--continue',
]);

const AGENT_RESERVED_INTERACTIVE_FLAGS: Record<WorkerAgentType, ReadonlySet<string>> = {
  'claude-code': new Set(['--print', '-p']),
  codex: new Set([]),
  agy: new Set(['-i', '--interactive']),
};

function tokenizeArgvString(raw: string): { ok: true; tokens: string[] } | { ok: false; error: string } {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let hasToken = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\' && i + 1 < raw.length) {
        const next = raw[i + 1]!;
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          current += next;
          i += 1;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < raw.length) {
      current += raw[i + 1]!;
      i += 1;
      hasToken = true;
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (quote !== null) {
    return { ok: false, error: 'Unterminated quote in agentArgs' };
  }
  if (hasToken) tokens.push(current);
  return { ok: true, tokens };
}

/**
 * Parses extra CLI flags for direct PTY-spawned interactive Workers (no shell).
 * Allows safe user/model flags such as `--model`, `--effort`, `--permission-mode`,
 * and rejects flags that collide with Pulse Canvas hook or session management.
 */
export function parseSafeInteractiveAgentArgs(
  agentType: WorkerAgentType,
  rawArgs?: string,
): { ok: true; args: string[] } | { ok: false; error: string } {
  if (typeof rawArgs !== 'string' || !rawArgs.trim()) {
    return { ok: true, args: [] };
  }
  const tokenized = tokenizeArgvString(rawArgs.trim());
  if (!tokenized.ok) return tokenized;

  const agentReserved = AGENT_RESERVED_INTERACTIVE_FLAGS[agentType];
  for (let i = 0; i < tokenized.tokens.length; i += 1) {
    const token = tokenized.tokens[i]!;
    const flagName = token.includes('=') ? token.slice(0, token.indexOf('=')) : token;
    if (COMMON_RESERVED_INTERACTIVE_FLAGS.has(flagName) || agentReserved.has(flagName)) {
      return {
        ok: false,
        error: `CLI flag "${flagName}" is managed by Pulse Canvas and cannot be passed via agentArgs`,
      };
    }
    if (agentType === 'codex' && (flagName === '-c' || flagName === '--config')) {
      const configValue = token.includes('=')
        ? token.slice(token.indexOf('=') + 1)
        : (tokenized.tokens[i + 1] ?? '');
      if (/^(notify|shell_environment_policy)\b/i.test(configValue.trim())) {
        return {
          ok: false,
          error: `Codex config "${configValue.trim()}" is managed by Pulse Canvas and cannot be overridden via agentArgs`,
        };
      }
    }
  }
  return { ok: true, args: tokenized.tokens };
}

// Direct PTY launch is shared by the desktop host and daemon. Never leave an
// interactive login shell behind after the CLI exits.
export function prepareInteractiveWorker(
  agentType: WorkerAgentType,
  ids: { dispatchId: string; ptySessionId: string; cliSessionId?: string; codexSessionMarker?: string },
  prompt: string,
  workspaceId?: string,
  cwd?: string,
  extraArgs?: readonly string[],
) {
  if (agentType === 'claude-code') {
    ensureManagedWorkspaceTrustedForClaude(cwd);
  }
  const codexSessionMarker =
    agentType === 'codex'
      ? ids.codexSessionMarker?.trim() || `pulse-worker-${sanitizeId(ids.dispatchId)}`
      : undefined;
  const effectivePrompt = codexSessionMarker
    ? prompt.trim()
      ? `${prompt.trim()}\n\n${formatCodexBindingComment(codexSessionMarker)}`
      : formatCodexBindingComment(codexSessionMarker)
    : prompt;
  const hooks = prepareWorkerPtyHooks(agentType, ids.dispatchId, ids.ptySessionId, undefined, true, effectivePrompt);
  const args: string[] = [];
  if (agentType === 'claude-code' && ids.cliSessionId && hooks.claudeSettingsFile) {
    args.push('--session-id', ids.cliSessionId, '--settings', hooks.claudeSettingsFile);
  }
  if (agentType === 'codex' && hooks.codexNotifyCommand) {
    args.push('-c', `notify=${JSON.stringify(hooks.codexNotifyCommand)}`);
    if (workspaceId) {
      args.push('-c', `shell_environment_policy.set.PULSE_CANVAS_WORKSPACE_ID=${JSON.stringify(workspaceId)}`);
    }
  }
  if (agentType === 'agy') {
    ensureAgyWorkerHook();
    const managedCwd = isManagedCanvasWorkspaceDir(cwd);
    if (managedCwd) {
      args.push('--settings', JSON.stringify({ trustedWorkspaces: [managedCwd] }));
    }
    if (extraArgs?.length) {
      args.push(...extraArgs);
    }
    args.push('-i', effectivePrompt);
  } else {
    if (extraArgs?.length) {
      args.push(...extraArgs);
    }
    args.push('--', effectivePrompt);
  }
  return {
    command: getWorkerCliCommand(agentType),
    args,
    ...(hooks.env ? { env: hooks.env } : {}),
    ...(codexSessionMarker ? { codexSessionMarker } : {}),
  };
}

export function cleanupWorkerHookFiles(dispatchId: string, hookDir = DEFAULT_HOOK_DIR): void {
  const safeId = sanitizeId(dispatchId);
  for (const suffix of ['.state.json', '.tools.jsonl', '.claude-settings.json', '.claude-stop.mjs', '.codex-notify.mjs', '.agy-hook.mjs']) {
    try {
      rmSync(join(hookDir, `${safeId}${suffix}`), { force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
}

function parseEventRecord(parsed: Partial<WorkerHookStatusEvent>): WorkerHookStatusEvent | null {
  if (
    typeof parsed.dispatchId !== 'string' ||
    typeof parsed.ptySessionId !== 'string' ||
    typeof parsed.state !== 'string'
  ) {
    return null;
  }
  const rawTool = parsed.toolEvent;
  const toolEvent: WorkerHookToolEvent | undefined =
    rawTool &&
    typeof rawTool === 'object' &&
    (rawTool.phase === 'start' || rawTool.phase === 'end') &&
    typeof rawTool.toolName === 'string' &&
    rawTool.toolName.trim().length > 0
      ? {
          ...(typeof rawTool.toolId === 'string' && rawTool.toolId ? { toolId: rawTool.toolId } : {}),
          phase: rawTool.phase,
          toolName: rawTool.toolName.trim().slice(0, 80),
          ...(typeof rawTool.detail === 'string' && rawTool.detail ? { detail: rawTool.detail.slice(0, 200) } : {}),
          ...(typeof rawTool.error === 'string' && rawTool.error ? { error: rawTool.error.slice(0, 240) } : {}),
        }
      : undefined;
  return {
    dispatchId: parsed.dispatchId,
    ptySessionId: parsed.ptySessionId,
    state: parsed.state as WorkerLiveState,
    ts: typeof parsed.ts === 'number' ? parsed.ts : Date.now(),
    cliSessionId: typeof parsed.cliSessionId === 'string' && parsed.cliSessionId ? parsed.cliSessionId : undefined,
    codexSessionId: typeof parsed.codexSessionId === 'string' ? parsed.codexSessionId : undefined,
    transcriptPath: typeof parsed.transcriptPath === 'string' && parsed.transcriptPath ? parsed.transcriptPath : undefined,
    attentionPrompt:
      typeof parsed.attentionPrompt === 'string' && parsed.attentionPrompt.trim()
        ? parsed.attentionPrompt.trim().slice(0, 400)
        : undefined,
    prompt: typeof parsed.prompt === 'string' ? parsed.prompt.slice(0, 4096) : undefined,
    turnId: typeof parsed.turnId === 'string' ? parsed.turnId : undefined,
    reply: typeof parsed.reply === 'string' ? parsed.reply.slice(0, 8192) : undefined,
    summaryLine: typeof parsed.summaryLine === 'string' ? parsed.summaryLine : undefined,
    ...(toolEvent ? { toolEvent } : {}),
  };
}

function parseStateFile(filePath: string): WorkerHookStatusEvent | null {
  try {
    const raw = readFileSync(filePath, 'utf-8').trim();
    if (!raw) return null;
    return parseEventRecord(JSON.parse(raw) as Partial<WorkerHookStatusEvent>);
  } catch {
    return null;
  }
}

/**
 * Single lightweight `fs.watch` listener for all PTY worker hook status files.
 * No local HTTP server, no port files, no `curl`, survives host restarts cleanly.
 */
export class WorkerHookWatcher {
  private watcher: FSWatcher | null = null;
  private readonly lastSeenTs = new Map<string, number>();
  private readonly lastToolsOffset = new Map<string, number>();

  constructor(
    private readonly onEvent: (event: WorkerHookStatusEvent) => void,
    private readonly hookDir = DEFAULT_HOOK_DIR,
  ) {}

  forget(ptySessionId: string, dispatchId?: string): void {
    this.lastSeenTs.delete(ptySessionId);
    if (dispatchId) {
      const safeId = sanitizeId(dispatchId);
      const toolsPath = join(this.hookDir, `${safeId}.tools.jsonl`);
      if (!existsSync(toolsPath)) {
        this.lastToolsOffset.delete(toolsPath);
      }
    }
  }

  private drainToolsFile(fullPath: string): void {
    if (!existsSync(fullPath)) {
      this.lastToolsOffset.delete(fullPath);
      return;
    }
    const prevOffset = this.lastToolsOffset.get(fullPath) ?? 0;
    const read = readAppendedFileLines(fullPath, prevOffset);
    if (!read) return;
    this.lastToolsOffset.set(fullPath, read.nextOffset);
    for (const line of read.lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const event = parseEventRecord(JSON.parse(trimmed) as Partial<WorkerHookStatusEvent>);
        if (event) this.onEvent(event);
      } catch {
        // Ignore malformed partial lines.
      }
    }
  }

  start(): void {
    if (this.watcher) return;
    const dir = ensureHookDir(this.hookDir);
    try {
      this.watcher = watch(dir, (_eventType, filename) => {
        if (!filename) return;
        const fullPath = join(dir, filename);
        if (filename.endsWith('.tools.jsonl')) {
          this.drainToolsFile(fullPath);
          return;
        }
        if (!filename.endsWith('.state.json')) return;
        const event = parseStateFile(fullPath);
        if (!event) return;
        const prev = this.lastSeenTs.get(event.ptySessionId) ?? 0;
        if (event.ts < prev) return;
        this.lastSeenTs.set(event.ptySessionId, event.ts);
        try {
          this.onEvent(event);
        } catch {
          // Never let a listener exception tear down the watcher.
        }
      });
      this.watcher.unref?.();
    } catch {
      this.watcher = null;
    }
  }

  stop(): void {
    try {
      this.watcher?.close();
    } catch {
      // Ignore close errors.
    }
    this.watcher = null;
    this.lastSeenTs.clear();
    this.lastToolsOffset.clear();
  }
}
