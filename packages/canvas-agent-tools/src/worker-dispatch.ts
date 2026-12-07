const nextUuid = (): string => globalThis.crypto.randomUUID();

export const WORKER_AGENT_TYPES = ['claude-code', 'codex'] as const;
export type WorkerAgentType = (typeof WORKER_AGENT_TYPES)[number];

export const WORKER_INLINE_PROMPT_THRESHOLD = 1600;

export interface WorkerDispatchResult {
  ok: true;
  dispatchId: string;
  ptySessionId: string;
  agentType: WorkerAgentType;
  title: string;
  cwd: string;
  cliSessionId?: string;
  codexSessionMarker?: string;
  workspaceId?: string;
}

export interface WorkerLaunchCommandInput {
  agentType: WorkerAgentType;
  prompt?: string;
  promptFile?: string;
  cliSessionId?: string;
  codexSessionMarker?: string;
  codexSessionId?: string;
  resume?: boolean;
  dangerousMode?: boolean;
  agentArgs?: string;
  commandOverride?: string;
}

export type WorkerLaunchCommandPlan =
  | { commandLine: string }
  | { error: 'unknown-agent' | 'missing-session-id' };

const CLEAR_TERMINAL_COMMAND = "printf '\\033[2J\\033[H'";

const CODEX_CANVAS_ENV_FLAGS = ['PULSE_CANVAS_WORKSPACE_ID', 'PULSE_CANVAS_NODE_ID']
  .map((name) => ` -c "shell_environment_policy.set.${name}=\\"$${name}\\""`)
  .join('');

const shellQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;

export function isWorkerAgentType(value: unknown): value is WorkerAgentType {
  return typeof value === 'string' && (WORKER_AGENT_TYPES as readonly string[]).includes(value);
}

export function getWorkerCliCommand(agentType: WorkerAgentType): string {
  switch (agentType) {
    case 'claude-code':
      return 'claude';
    case 'codex':
      return 'codex';
  }
}

export function buildWorkerDispatchIds(agentType: WorkerAgentType): {
  dispatchId: string;
  ptySessionId: string;
  cliSessionId?: string;
  codexSessionMarker?: string;
} {
  const shortPrefix = agentType === 'claude-code' ? 'cc' : 'cdx';
  const shortId = nextUuid().replace(/-/g, '').slice(0, 6);
  const dispatchId = `w-${shortPrefix}-${shortId}`;
  const ptySessionId = `worker:${dispatchId}`;
  if (agentType === 'claude-code') {
    return { dispatchId, ptySessionId, cliSessionId: nextUuid() };
  }
  return { dispatchId, ptySessionId, codexSessionMarker: `pulse-worker-${shortId}` };
}

export function formatCodexBindingComment(marker: string): string {
  return `<!-- pulse-session:${marker} -->`;
}

export function planWorkerLaunchCommand(input: WorkerLaunchCommandInput): WorkerLaunchCommandPlan {
  const command = input.commandOverride?.trim() || getWorkerCliCommand(input.agentType);
  if (!command) return { error: 'unknown-agent' };

  const effectivePrompt = input.prompt?.trim() ?? '';
  const bindingPrompt =
    input.agentType === 'codex' && !input.resume && input.codexSessionMarker
      ? formatCodexBindingComment(input.codexSessionMarker)
      : '';
  const promptForCommand =
    bindingPrompt && effectivePrompt
      ? `${effectivePrompt}\n\n${bindingPrompt}`
      : bindingPrompt && !input.promptFile
        ? bindingPrompt
        : effectivePrompt;

  const dangerousFlag = input.dangerousMode
    ? input.agentType === 'claude-code'
      ? ' --dangerously-skip-permissions'
      : ' --dangerously-bypass-approvals-and-sandbox'
    : '';
  const canvasEnvFlags = input.agentType === 'codex' ? CODEX_CANVAS_ENV_FLAGS : '';
  const extraArgs = input.agentArgs?.trim() ? ` ${input.agentArgs.trim()}` : '';
  const commonFlags = `${canvasEnvFlags}${dangerousFlag}${extraArgs}`;

  if (input.resume) {
    if (input.agentType === 'claude-code') {
      if (!input.cliSessionId) return { error: 'missing-session-id' };
      return {
        commandLine: `${CLEAR_TERMINAL_COMMAND}; ${command} --resume ${shellQuote(input.cliSessionId)}${commonFlags}\n`,
      };
    }
    if (!input.codexSessionId) return { error: 'missing-session-id' };
    return {
      commandLine: `${CLEAR_TERMINAL_COMMAND}; ${command}${commonFlags} resume ${shellQuote(input.codexSessionId)}\n`,
    };
  }

  const sessionFlag =
    input.agentType === 'claude-code' && input.cliSessionId
      ? ` --session-id ${shellQuote(input.cliSessionId)}`
      : '';
  const flags = `${sessionFlag}${commonFlags}`;

  if (input.promptFile) {
    if (bindingPrompt) {
      return {
        commandLine: `__prompt=$(printf '%s\\n\\n%s' "$(cat ${shellQuote(input.promptFile)})" ${shellQuote(bindingPrompt)}) && ${CLEAR_TERMINAL_COMMAND} && ${command}${flags} "$__prompt"\n`,
      };
    }
    return {
      commandLine: `__prompt=$(cat ${shellQuote(input.promptFile)}) && ${CLEAR_TERMINAL_COMMAND} && ${command}${flags} "$__prompt"\n`,
    };
  }

  if (promptForCommand) {
    return {
      commandLine: `${CLEAR_TERMINAL_COMMAND}; ${command}${flags} ${shellQuote(promptForCommand)}\n`,
    };
  }

  return {
    commandLine: `${CLEAR_TERMINAL_COMMAND}; ${command}${flags}\n`,
  };
}

/**
 * Strip ANSI CSI/OSC escape sequences and carriage-return overwrite frames so
 * Router agents receive clean readable terminal output from `worker_read_output`.
 */
export function stripAnsiControlChars(raw: string): string {
  const withoutOsc = raw.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
  const withoutCsi = withoutOsc.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  const withoutSingleEsc = withoutCsi.replace(/\x1b[@-Z\\-_]/g, '');
  return withoutSingleEsc.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export const WORKER_MENTION_PREFIX = 'worker:';

export type WorkerMentionRef =
  | {
      kind: 'type';
      agentType: WorkerAgentType;
      label: string;
    }
  | {
      kind: 'session';
      ptySessionId: string;
      agentType: string;
      label: string;
    };

const WORKER_MENTION_RE = /@\[worker:((?:[^\]]|\](?=\]))+)\]/g;

function decodeWorkerMentionPart(value: string): string {
  const unescaped = value.replace(/\]\]/g, ']');
  try {
    return decodeURIComponent(unescaped);
  } catch {
    return unescaped;
  }
}

export function parseWorkerMention(raw: string): WorkerMentionRef | null {
  if (!raw.startsWith(WORKER_MENTION_PREFIX)) return null;
  const body = raw.slice(WORKER_MENTION_PREFIX.length);
  if (body.startsWith('type:')) {
    const parts = body.slice('type:'.length).split('|');
    if (parts.length < 2) return null;
    const agentType = decodeWorkerMentionPart(parts[0]).trim();
    const label = decodeWorkerMentionPart(parts.slice(1).join('|')).trim();
    if (!isWorkerAgentType(agentType) || !label) return null;
    return { kind: 'type', agentType, label };
  }
  if (body.startsWith('session:')) {
    const parts = body.slice('session:'.length).split('|');
    if (parts.length < 3) return null;
    const ptySessionId = decodeWorkerMentionPart(parts[0]).trim();
    const agentType = decodeWorkerMentionPart(parts[1]).trim();
    const label = decodeWorkerMentionPart(parts.slice(2).join('|')).trim();
    if (!ptySessionId || !agentType || !label) return null;
    return { kind: 'session', ptySessionId, agentType, label };
  }
  return null;
}

export function parseWorkerMentions(text: string): WorkerMentionRef[] {
  if (!text || !text.includes('@[worker:')) return [];
  const results: WorkerMentionRef[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(WORKER_MENTION_RE)) {
    const ref = parseWorkerMention(`${WORKER_MENTION_PREFIX}${match[1]}`);
    if (!ref) continue;
    const key = ref.kind === 'type' ? `type:${ref.agentType}` : `session:${ref.ptySessionId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(ref);
  }
  return results;
}

/**
 * Build concise Router Agent routing instructions when the user explicitly
 * @-mentions a built-in worker type or an already-dispatched worker session.
 */
export function buildWorkerMentionPromptGuidance(text: string): string | null {
  const mentions = parseWorkerMentions(text);
  if (mentions.length === 0) return null;
  const lines: string[] = [
    '## Explicit Worker @-Mentions in This Turn',
    'The user explicitly @-mentioned the following coding worker(s):',
  ];
  for (const mention of mentions) {
    if (mention.kind === 'type') {
      lines.push(
        `- Worker type \`${mention.agentType}\` (${mention.label}): dispatch the requested coding task asynchronously via \`worker_dispatch\` with \`agentType: "${mention.agentType}"\`.`,
      );
    } else {
      lines.push(
        `- Active worker session \`${mention.ptySessionId}\` (${mention.agentType} — ${mention.label}): interact with this existing worker via \`worker_send\` (to send follow-up instructions) or \`worker_read_output\` (to inspect its latest output) using \`ptySessionId: "${mention.ptySessionId}"\`.`,
      );
    }
  }
  return lines.join('\n');
}

export type WorkerLifecycleStatus = 'running' | 'waiting_input' | 'idle' | 'exited' | 'failed';

export interface WorkerWakeupEvent {
  dispatchId: string;
  ptySessionId: string;
  agentType: WorkerAgentType;
  title: string;
  status: Exclude<WorkerLifecycleStatus, 'running'>;
  exitCode?: number;
  outputTail?: string;
}

const WAITING_INPUT_PATTERNS: readonly RegExp[] = [
  /\bdo you want to proceed\b/i,
  /\ballow once\b|\ballow for this session\b|\byes,\s*allow\b/i,
  /\bapprove\b.*\?/i,
  /\bcontinue\?\s*(\[y\/n\]|\(y\/n\))?/i,
  /\[(?:y\/n|Y\/n|y\/N)\]|\((?:y\/n|Y\/n|y\/N)\)\s*[:?]?\s*$/,
  /\bpress enter to (?:continue|confirm|proceed)\b/i,
  /\bwaiting for (?:user )?(?:input|confirmation|approval)\b/i,
];

const IDLE_PROMPT_PATTERNS: readonly RegExp[] = [
  /^[❯›>]\s*$/,
  /^(?:claude|codex)\s*[❯›>]\s*$/i,
  /^[^\n]*[$%#]\s*$/,
];

/**
 * Inspect trailing PTY output to classify whether a coding worker CLI is
 * waiting for interactive confirmation, idle at its prompt, or still running.
 */
export function detectWorkerTerminalState(
  rawOutput: string,
): 'waiting_input' | 'idle' | 'running' {
  const cleaned = stripAnsiControlChars(rawOutput);
  const lines = cleaned
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return 'running';

  const tailLines = lines.slice(-12);
  const tailBlock = tailLines.join('\n');
  for (const pattern of WAITING_INPUT_PATTERNS) {
    if (pattern.test(tailBlock)) return 'waiting_input';
  }

  const lastLine = tailLines[tailLines.length - 1] ?? '';
  for (const pattern of IDLE_PROMPT_PATTERNS) {
    if (pattern.test(lastLine)) return 'idle';
  }
  return 'running';
}

/**
 * Build a concise follow-up prompt injected into the owning Router Agent
 * conversation when a dispatched worker finishes, fails, or needs input.
 */
export function buildWorkerWakeupMessage(event: WorkerWakeupEvent): string {
  const cleanedTail = event.outputTail
    ? stripAnsiControlChars(event.outputTail).slice(-2500).trim()
    : '';
  const statusSummary =
    event.status === 'exited'
      ? `exited (code ${event.exitCode ?? 0})`
      : event.status === 'failed'
        ? `failed (exit code ${event.exitCode ?? 1})`
        : event.status === 'waiting_input'
          ? 'is waiting for user confirmation/input'
          : 'appears idle after completing its current turn';

  const guidance =
    event.status === 'waiting_input'
      ? 'Briefly tell the user what confirmation or input the worker is asking for so they can reply in chat or click the worker card to approve in the terminal.'
      : event.status === 'failed'
        ? 'Summarize the failure from the output tail and suggest the next step (or retry/fix if appropriate).'
        : 'Inspect the output tail (and verify git diff/tests if needed), summarize the outcome concisely for the user, or call worker_send if follow-up work is required.';

  const lines = [
    `[Worker Event] Worker "${event.title}" (${event.agentType}, dispatchId=${event.dispatchId}, ptySessionId=${event.ptySessionId}) ${statusSummary}.`,
    guidance,
  ];
  if (cleanedTail) {
    lines.push('', 'Recent terminal output:', '```', cleanedTail, '```');
  }
  return lines.join('\n');
}
