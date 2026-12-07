import { randomUUID } from 'node:crypto';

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
  const shortId = randomUUID().replace(/-/g, '').slice(0, 6);
  const dispatchId = `w-${shortPrefix}-${shortId}`;
  const ptySessionId = `worker:${dispatchId}`;
  if (agentType === 'claude-code') {
    return { dispatchId, ptySessionId, cliSessionId: randomUUID() };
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
