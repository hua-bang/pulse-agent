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
