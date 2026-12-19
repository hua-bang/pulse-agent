import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkerAgentType, WorkerLiveState } from './worker-dispatch.js';

export interface WorkerHookStatusEvent {
  dispatchId: string;
  ptySessionId: string;
  state: WorkerLiveState;
  ts: number;
  codexSessionId?: string;
  summaryLine?: string;
  reply?: string;
  prompt?: string;
  turnId?: string;
}

export interface PreparedWorkerPtyHooks {
  claudeSettingsFile?: string;
  codexNotifyCommand?: string[];
  stateFile: string;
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
 * Build a tiny POSIX command that atomically writes a single-line JSON status
 * file and prints nothing to stdout (so Claude Code never injects hook stdout
 * into model context).
 */
function buildAtomicStateWriteCommand(
  stateFile: string,
  dispatchId: string,
  ptySessionId: string,
  state: WorkerLiveState,
): string {
  const tmpFile = `${stateFile}.tmp.$$`;
  const payload = JSON.stringify({ dispatchId, ptySessionId, state });
  // Append numeric timestamp in shell so each write has a fresh ts without spawning node.
  const jsonPrefix = payload.slice(0, -1);
  return `printf '%s,"ts":%s000}\\n' ${shellQuote(jsonPrefix)} "$(date +%s)" > ${shellQuote(tmpFile)} && mv -f ${shellQuote(tmpFile)} ${shellQuote(stateFile)} >/dev/null 2>&1 || true`;
}

/**
 * Prepare zero-config-pollution, turn-level PTY status hooks for Claude Code
 * (`--settings <tmp>`) or Codex (`-c notify=[...]`). Never modifies the user's
 * `~/.claude/settings.json` or `~/.codex/config.toml`.
 */
export function prepareWorkerPtyHooks(
  agentType: WorkerAgentType,
  dispatchId: string,
  ptySessionId: string,
  hookDir = DEFAULT_HOOK_DIR,
  includeReply = false,
): PreparedWorkerPtyHooks {
  const dir = ensureHookDir(hookDir);
  const safeId = sanitizeId(dispatchId);
  const stateFile = join(dir, `${safeId}.state.json`);

  if (agentType === 'claude-code') {
    const settingsFile = join(dir, `${safeId}.claude-settings.json`);
    const stopScript = join(dir, `${safeId}.claude-stop.mjs`);
    if (includeReply) {
      writeFileSync(stopScript, [
        "import { readFileSync, renameSync, writeFileSync } from 'node:fs';",
        "const payload = JSON.parse(readFileSync(0, 'utf8'));",
        "const submitted = payload.hook_event_name === 'UserPromptSubmit';",
        "const prompt = submitted && typeof payload.prompt === 'string' ? payload.prompt.slice(0, 4096) : '';",
        "const reply = typeof payload.last_assistant_message === 'string' ? payload.last_assistant_message.slice(0, 8192) : '';",
        `const out = { ...${JSON.stringify({ dispatchId, ptySessionId })}, state: submitted ? 'running' : 'idle', ts: Date.now(), prompt, reply, summaryLine: reply.slice(0, 120) };`,
        `const dest = ${JSON.stringify(stateFile)};`,
        // fs.watch can coalesce a quick submit and stop. Preserve that submit
        // only for the same live CLI session, never from an earlier completion.
        "out.sessionId = payload.session_id;",
        "if (!submitted && out.sessionId) {",
        "  try {",
        "    const prev = JSON.parse(readFileSync(dest, 'utf8'));",
        "    if (prev.state === 'running' && prev.dispatchId === out.dispatchId &&",
        "        prev.ptySessionId === out.ptySessionId && prev.sessionId === out.sessionId) {",
        "      out.prompt = prev.prompt;",
        "    }",
        "  } catch {}",
        "}",
        "const tmp = dest + '.' + process.pid;",
        "writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 });",
        'renameSync(tmp, dest);',
      ].join('\n'), { mode: 0o600 });
    }
    const makeHook = (state: WorkerLiveState) => [
      {
        hooks: [
          {
            type: 'command',
            command: includeReply && (state === 'idle' || state === 'running')
              ? `ELECTRON_RUN_AS_NODE=1 ${shellQuote(process.execPath)} ${shellQuote(stopScript)}`
              : buildAtomicStateWriteCommand(stateFile, dispatchId, ptySessionId, state),
            // Finish the local atomic write before the next interactive hook starts.
            async: !(includeReply && (state === 'idle' || state === 'running')),
          },
        ],
      },
    ];
    const settings = {
      hooks: {
        UserPromptSubmit: makeHook('running'),
        Notification: [
          {
            matcher: 'permission_prompt|elicitation_dialog',
            hooks: [
              {
                type: 'command',
                command: buildAtomicStateWriteCommand(stateFile, dispatchId, ptySessionId, 'needs_attention'),
                async: true,
              },
            ],
          },
        ],
        Stop: makeHook('idle'),
        StopFailure: makeHook('error'),
      },
    };
    const tmp = `${settingsFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(settings), 'utf-8');
    renameSync(tmp, settingsFile);
    return { claudeSettingsFile: settingsFile, stateFile };
  }

  if (agentType === 'agy') {
    return { stateFile };
  }

  // Codex invokes `notify` with one JSON argument on `agent-turn-complete`.
  const notifyScript = join(dir, `${safeId}.codex-notify.mjs`);
  const scriptBody = [
    "import { renameSync, writeFileSync } from 'node:fs';",
    'const raw = process.argv[2] || "{}";',
    'let payload = {};',
    'try { payload = JSON.parse(raw); } catch {}',
    'const msg = typeof payload["last-assistant-message"] === "string" ? payload["last-assistant-message"].split("\\n")[0].trim().slice(0, 120) : "";',
    'const threadId = typeof payload["thread-id"] === "string" ? payload["thread-id"] : undefined;',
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

export function cleanupWorkerHookFiles(dispatchId: string, hookDir = DEFAULT_HOOK_DIR): void {
  const safeId = sanitizeId(dispatchId);
  for (const suffix of ['.state.json', '.claude-settings.json', '.claude-stop.mjs', '.codex-notify.mjs']) {
    try {
      rmSync(join(hookDir, `${safeId}${suffix}`), { force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
}

function parseStateFile(filePath: string): WorkerHookStatusEvent | null {
  try {
    const raw = readFileSync(filePath, 'utf-8').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<WorkerHookStatusEvent>;
    if (
      typeof parsed.dispatchId !== 'string' ||
      typeof parsed.ptySessionId !== 'string' ||
      typeof parsed.state !== 'string'
    ) {
      return null;
    }
    return {
      dispatchId: parsed.dispatchId,
      ptySessionId: parsed.ptySessionId,
      state: parsed.state as WorkerLiveState,
      ts: typeof parsed.ts === 'number' ? parsed.ts : Date.now(),
      codexSessionId: typeof parsed.codexSessionId === 'string' ? parsed.codexSessionId : undefined,
      prompt: typeof parsed.prompt === 'string' ? parsed.prompt.slice(0, 4096) : undefined,
      turnId: typeof parsed.turnId === 'string' ? parsed.turnId : undefined,
      reply: typeof parsed.reply === 'string' ? parsed.reply.slice(0, 8192) : undefined,
      summaryLine: typeof parsed.summaryLine === 'string' ? parsed.summaryLine : undefined,
    };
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

  constructor(
    private readonly onEvent: (event: WorkerHookStatusEvent) => void,
    private readonly hookDir = DEFAULT_HOOK_DIR,
  ) {}

  start(): void {
    if (this.watcher) return;
    const dir = ensureHookDir(this.hookDir);
    try {
      this.watcher = watch(dir, (_eventType, filename) => {
        if (!filename || !filename.endsWith('.state.json')) return;
        const fullPath = join(dir, filename);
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
  }
}
