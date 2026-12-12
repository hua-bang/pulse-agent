import type { AgentNodeData } from '../../../types';

const TEAM_AUTO_RESUME_MAX_ATTEMPTS = 2;
const TEAM_AUTO_RESUME_RETRY_AFTER_MS = 8_000;
const CLEAR_TERMINAL_COMMAND = "printf '\\033[2J\\033[H'";

const shellQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;

/**
 * Codex can run tool commands in a shared app-server daemon. That daemon keeps
 * the environment of the PTY that first started it, so a second Codex node
 * read and wrote the first node's canvas. These overrides re-apply this PTY's
 * canvas identity to every command the session runs. The shell expands the
 * values from the PTY env, which ownerTerminal sets per node.
 */
const CODEX_CANVAS_ENV_FLAGS = ['PULSE_CANVAS_WORKSPACE_ID', 'PULSE_CANVAS_NODE_ID']
  .map((name) => ` -c "shell_environment_policy.set.${name}=\\"$${name}\\""`)
  .join('');

const hasQueuedLaunchPrompt = (data: AgentNodeData): boolean =>
  !!(data.inlinePrompt?.trim() || data.promptFile?.trim());

const hasTeamWarmupLaunch = (data: AgentNodeData): boolean =>
  !!data.agentTeamId && data.agentTeamWarmup === true;

export type CodingAgentView = 'setup' | 'running' | 'restart';

export const resolveCodingAgentView = (data: AgentNodeData): CodingAgentView => {
  if (data.viewMode) return data.viewMode;
  const hasPriorSession = !!data.sessionId || !!data.scrollback;
  if (hasPriorSession) return 'restart';
  if (data.status === 'running' || data.status === 'done' || data.status === 'error') return 'running';
  return 'setup';
};

export const resolveInitialCodingAgentView = (
  data: AgentNodeData,
  options: { isMirrorTerminal: boolean; shouldResumeOnMount: boolean; isTeamManagedAgent: boolean },
): CodingAgentView => {
  if (options.isMirrorTerminal || options.shouldResumeOnMount) return 'running';
  if (options.isTeamManagedAgent && (data.viewMode === 'running' || data.status === 'running')) {
    return 'restart';
  }
  const hasPriorSession =
    !!(data.sessionId && data.sessionId.length > 0)
    || !!(data.scrollback && data.scrollback.length > 0);
  if (data.viewMode === 'running' && hasPriorSession) return 'restart';
  return resolveCodingAgentView(data);
};

export const buildCodingAgentLaunchData = (
  current: AgentNodeData,
  params: {
    agentType: string;
    cwd: string;
    prompt: string;
    dangerousMode: boolean;
    sessionId: string;
    cliSessionId?: string;
  },
): AgentNodeData => ({
  ...current,
  agentType: params.agentType,
  cwd: params.cwd,
  inlinePrompt: params.prompt,
  lastInitPrompt: params.prompt || current.lastInitPrompt || '',
  draftPrompt: undefined,
  dangerousMode: params.dangerousMode,
  status: 'running',
  sessionId: params.sessionId,
  scrollback: '',
  cliSessionId: params.cliSessionId,
  agySessionToken: undefined,
  codexSessionId: undefined,
  codexSessionMarker: undefined,
});

export const buildCodingAgentRestartData = (
  current: AgentNodeData,
  params: {
    agentType: string;
    cwd: string;
    savedPrompt: string;
    sessionId: string;
    shouldResume: boolean;
  },
): AgentNodeData => ({
  ...current,
  agentType: params.agentType,
  cwd: params.cwd,
  inlinePrompt: params.shouldResume ? '' : params.savedPrompt,
  status: 'running',
  sessionId: params.sessionId,
  scrollback: '',
  cliSessionId: (params.agentType === 'claude-code' || params.agentType === 'agy') && params.shouldResume
    ? current.cliSessionId
    : undefined,
  agySessionToken: undefined,
  codexSessionId: params.agentType === 'codex' && params.shouldResume
    ? current.codexSessionId
    : undefined,
  codexSessionMarker: undefined,
});

export interface CodingAgentResumeBinding {
  canResume: boolean;
  sessionKey: string | undefined;
}

/** The only persisted identifiers that may address a previous CLI conversation. */
export const getCodingAgentResumeBinding = (data: AgentNodeData): CodingAgentResumeBinding => {
  const sessionKey = data.agentType === 'claude-code' || data.agentType === 'agy'
    ? data.cliSessionId
    : data.agentType === 'codex'
      ? data.codexSessionId
      : data.agentType === 'pi'
        ? data.piSessionKey
        : undefined;
  return { canResume: !!sessionKey, sessionKey };
};

export const shouldAutoResumeCodingAgentSession = (data: AgentNodeData): boolean => {
  if (data.status !== 'running' || data.viewMode !== 'running') return false;
  if (hasQueuedLaunchPrompt(data) || hasTeamWarmupLaunch(data)) return false;
  if (!data.sessionId && !data.scrollback) return false;
  return getCodingAgentResumeBinding(data).canResume;
};

export const shouldConsiderTeamAutoResume = (data: AgentNodeData): boolean => {
  if (!getCodingAgentResumeBinding(data).canResume) return false;
  if (hasQueuedLaunchPrompt(data)) return false;
  return data.viewMode !== 'setup';
};

export interface TeamAutoResumeDecision {
  eligible: boolean;
  retryAfterMs: number | null;
}

export const getTeamAutoResumeDecision = (
  data: AgentNodeData,
  now = Date.now(),
): TeamAutoResumeDecision => {
  const { sessionKey } = getCodingAgentResumeBinding(data);
  if (!sessionKey) return { eligible: false, retryAfterMs: null };
  const previous = data.agentTeamAutoResume;
  if (previous?.sessionKey !== sessionKey) return { eligible: true, retryAfterMs: null };
  if ((previous?.attempts ?? 0) < TEAM_AUTO_RESUME_MAX_ATTEMPTS) {
    return { eligible: true, retryAfterMs: null };
  }
  const retryAfterMs = previous.lastAttemptAt
    ? Math.max(0, TEAM_AUTO_RESUME_RETRY_AFTER_MS - (now - previous.lastAttemptAt))
    : 0;
  return { eligible: retryAfterMs === 0, retryAfterMs };
};

export const nextTeamAutoResumeState = (
  data: AgentNodeData,
  now = Date.now(),
): NonNullable<AgentNodeData['agentTeamAutoResume']> => {
  const { sessionKey } = getCodingAgentResumeBinding(data);
  const previous = data.agentTeamAutoResume;
  const previousExpired = previous?.lastAttemptAt
    ? now - previous.lastAttemptAt >= TEAM_AUTO_RESUME_RETRY_AFTER_MS
    : false;
  const attempts = previous?.sessionKey === sessionKey && !previousExpired
    ? previous?.attempts ?? 0
    : 0;
  return { sessionKey, attempts: attempts + 1, lastAttemptAt: now };
};

export interface CodingAgentLaunchCommandRequest {
  agentType: string;
  command: string | undefined;
  resume: boolean;
  cliSessionId?: string;
  codexSessionId?: string;
  piFlags?: string;
  prompt?: string;
  promptFile?: string;
  codexBindingPrompt?: string;
  dangerousMode?: boolean;
  agentArgs?: string;
  teamManaged?: boolean;
}

export type CodingAgentLaunchCommandPlan =
  | { commandLine: string }
  | { error: 'unknown-agent' | 'missing-codex-session' | 'missing-agy-session' };

export const formatCodingAgentLaunchError = (
  error: Extract<CodingAgentLaunchCommandPlan, { error: string }>['error'],
  agentType: string,
): string => {
  if (error === 'missing-codex-session') return 'Cannot resume Codex: saved session id is missing.';
  if (error === 'missing-agy-session') return 'Cannot resume Antigravity: saved session id is missing.';
  return `Unknown agent type: ${agentType}`;
};

/**
 * Produces the one shell command that starts or resumes a coding CLI.
 * It never invents a "latest" session fallback: resume requires a node-owned
 * binding supplied by the caller.
 */
export const planCodingAgentLaunchCommand = (
  request: CodingAgentLaunchCommandRequest,
): CodingAgentLaunchCommandPlan => {
  if (!request.command) return { error: 'unknown-agent' };

  const effectivePrompt = request.prompt ?? '';
  const bindingPrompt = request.codexBindingPrompt ?? '';
  const promptForCommand = bindingPrompt && effectivePrompt
    ? `${effectivePrompt}\n\n${bindingPrompt}`
    : bindingPrompt && !request.promptFile
      ? bindingPrompt
      : effectivePrompt;
  const dangerousFlag = request.dangerousMode
    ? request.agentType === 'claude-code' || request.agentType === 'agy'
      ? ' --dangerously-skip-permissions'
      : request.agentType === 'codex'
        ? ' --dangerously-bypass-approvals-and-sandbox'
        : ''
    : '';
  const canvasEnvFlags = request.agentType === 'codex' ? CODEX_CANVAS_ENV_FLAGS : '';
  const commonFlags = canvasEnvFlags + dangerousFlag + (request.agentArgs ? ` ${request.agentArgs}` : '');
  const teamExitSuffix = request.teamManaged ? '; exit' : '';

  if (
    request.agentType === 'claude-code'
    && request.resume
    && request.cliSessionId
    && !effectivePrompt
    && !request.promptFile
  ) {
    return {
      commandLine: `${CLEAR_TERMINAL_COMMAND}; ${request.command} --resume ${request.cliSessionId}${commonFlags}${teamExitSuffix}\n`,
    };
  }

  if (
    request.agentType === 'agy'
    && request.resume
    && !effectivePrompt
    && !request.promptFile
  ) {
    if (!request.cliSessionId) return { error: 'missing-agy-session' };
    return {
      commandLine: `${CLEAR_TERMINAL_COMMAND}; ${request.command} --conversation ${shellQuote(request.cliSessionId)}${commonFlags}${teamExitSuffix}\n`,
    };
  }

  if (
    request.agentType === 'codex'
    && request.resume
    && !effectivePrompt
    && !request.promptFile
  ) {
    if (!request.codexSessionId) return { error: 'missing-codex-session' };
    return {
      commandLine: `${CLEAR_TERMINAL_COMMAND}; ${request.command}${commonFlags} resume ${shellQuote(request.codexSessionId)}${teamExitSuffix}\n`,
    };
  }

  const flags = (
    request.agentType === 'claude-code'
      ? ` ${request.resume && request.cliSessionId ? '--resume' : '--session-id'} ${request.cliSessionId ?? ''}`
      : request.agentType === 'agy' && request.resume && request.cliSessionId
        ? ` --conversation ${shellQuote(request.cliSessionId)}`
        : request.piFlags ?? ''
  ) + commonFlags;

  if (promptForCommand) {
    return {
      commandLine: `${CLEAR_TERMINAL_COMMAND}; ${request.command}${flags} ${shellQuote(promptForCommand)}${teamExitSuffix}\n`,
    };
  }
  if (request.promptFile) {
    if (bindingPrompt) {
      return {
        commandLine: `__prompt=$(printf '%s\\n\\n%s' "$(cat ${shellQuote(request.promptFile)})" ${shellQuote(bindingPrompt)}) && ${CLEAR_TERMINAL_COMMAND} && ${request.command}${flags} "$__prompt"${teamExitSuffix}\n`,
      };
    }
    return {
      commandLine: `__prompt=$(cat ${request.promptFile}) && ${CLEAR_TERMINAL_COMMAND} && ${request.command}${flags} "$__prompt"${teamExitSuffix}\n`,
    };
  }
  return {
    commandLine: `${CLEAR_TERMINAL_COMMAND}; ${request.command}${flags}${teamExitSuffix}\n`,
  };
};
