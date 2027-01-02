const nextUuid = (): string => globalThis.crypto.randomUUID();

export const WORKER_AGENT_TYPES = ['claude-code', 'codex', 'agy'] as const;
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
  /** Optional per-launch Claude Code `--settings <file>` path for lightweight PTY status hooks. */
  claudeSettingsFile?: string;
  /** Optional per-launch Codex `-c notify=[...]` command array for lightweight PTY status hooks. */
  codexNotifyCommand?: string[];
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
    case 'agy':
      return 'agy';
  }
}

export function buildWorkerDispatchIds(agentType: WorkerAgentType): {
  dispatchId: string;
  ptySessionId: string;
  cliSessionId?: string;
  codexSessionMarker?: string;
} {
  const shortPrefix = agentType === 'claude-code' ? 'cc' : agentType === 'agy' ? 'agy' : 'cdx';
  const shortId = nextUuid().replace(/-/g, '').slice(0, 6);
  const dispatchId = `w-${shortPrefix}-${shortId}`;
  const ptySessionId = `worker:${dispatchId}`;
  if (agentType === 'claude-code') {
    return { dispatchId, ptySessionId, cliSessionId: nextUuid() };
  }
  if (agentType === 'agy') {
    return { dispatchId, ptySessionId };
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
    ? input.agentType === 'claude-code' || input.agentType === 'agy'
      ? ' --dangerously-skip-permissions'
      : ' --dangerously-bypass-approvals-and-sandbox'
    : '';
  const canvasEnvFlags = input.agentType === 'codex' ? CODEX_CANVAS_ENV_FLAGS : '';
  const hookFlags =
    input.agentType === 'claude-code' && input.claudeSettingsFile
      ? ` --settings ${shellQuote(input.claudeSettingsFile)}`
      : input.agentType === 'codex' && input.codexNotifyCommand && input.codexNotifyCommand.length > 0
        ? ` -c ${shellQuote(`notify=${JSON.stringify(input.codexNotifyCommand)}`)}`
        : '';
  const extraArgs = input.agentArgs?.trim() ? ` ${input.agentArgs.trim()}` : '';
  const commonFlags = `${canvasEnvFlags}${hookFlags}${dangerousFlag}${extraArgs}`;

  if (input.resume) {
    if (input.agentType === 'claude-code') {
      if (!input.cliSessionId) return { error: 'missing-session-id' };
      return {
        commandLine: `${CLEAR_TERMINAL_COMMAND}; ${command} --resume ${shellQuote(input.cliSessionId)}${commonFlags}\n`,
      };
    }
    if (input.agentType === 'agy') {
      if (!input.cliSessionId) return { error: 'missing-session-id' };
      return {
        commandLine: `${CLEAR_TERMINAL_COMMAND}; ${command} --conversation ${shellQuote(input.cliSessionId)}${commonFlags}\n`,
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

// Split body and Enter into two writes so Ink/Ratatui TUIs (Claude Code, Codex,
// AGY) never swallow `\r` into a bracketed paste or single-frame burst.
export function formatWorkerSubmissionParts(
  agentType: WorkerAgentType,
  text: string,
  state?: WorkerLiveState,
): { body?: string; submit: string } {
  if (!text) return { submit: '\r' };
  if (agentType !== 'codex' || state === 'needs_attention') {
    return { body: text, submit: '\r' };
  }
  const paste = text.replaceAll('\x1b', '');
  return { body: `\x1b[200~${paste}\x1b[201~`, submit: '\r' };
}

export function formatWorkerSubmission(
  agentType: WorkerAgentType,
  text: string,
  state?: WorkerLiveState,
): string {
  const parts = formatWorkerSubmissionParts(agentType, text, state);
  return `${parts.body ?? ''}${parts.submit}`;
}

/**
 * Strip ANSI CSI/OSC escape sequences and fold carriage-return overwrite frames so
 * Router agents receive clean readable terminal output from `worker_read_output`.
 */
export function stripAnsiControlChars(raw: string): string {
  const withoutOsc = raw.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
  const withoutCsi = withoutOsc.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  const withoutSingleEsc = withoutCsi.replace(/\x1b[@-Z\\-_]/g, '');
  return withoutSingleEsc
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => {
      if (!line.includes('\r')) return line;
      const frames = line.split('\r');
      for (let i = frames.length - 1; i >= 0; i--) {
        if (frames[i].trim()) return frames[i];
      }
      return '';
    })
    .join('\n');
}

export type WorkerLiveState =
  | 'starting'
  | 'running'
  | 'needs_attention'
  | 'idle'
  | 'completed'
  | 'stopped'
  | 'exited'
  | 'error';

export interface StructuredWorkerStep {
  id: string;
  kind: 'tool' | 'thinking' | 'text' | 'note' | 'error' | 'followup';
  /** Only explicitly submitted messages and provider-reported replies have a speaker. */
  speaker?: 'user' | 'assistant';
  toolName?: string;
  detail?: string;
  status: 'running' | 'done' | 'error';
  startedAt?: number;
  durationMs?: number;
  turn?: number;
}

export type WorkerControlOwner = 'router' | 'user';

export interface StructuredWorkerSnapshot {
  /** Direct CLI tied to a single PTY lifetime. Never restart via a write. */
  interactive?: boolean;
  ownerScopeId?: string;
  /** Shared batch/turn identifier for workers dispatched together by the Router. */
  batchId?: string;
  /** Who currently drives this worker; user takeover silences automatic Router relays. */
  controlOwner?: WorkerControlOwner;
  dispatchId: string;
  ptySessionId: string;
  agentType: WorkerAgentType;
  title: string;
  cwd: string;
  workspaceId?: string;
  sessionId?: string;
  notifyOnComplete?: boolean;
  mode: 'structured' | 'terminal';
  state: WorkerLiveState;
  startedAt: number;
  /** Start timestamp of the current active turn (for multi-turn / resumed workers). */
  turnStartedAt?: number;
  finishedAt?: number;
  updatedAt?: number;
  exitCode?: number | null;
  cliSessionId?: string;
  codexSessionId?: string;
  /** Whether a concrete session/conversation ID is bound for lossless --resume / --conversation. */
  resumable?: boolean;
  /** Persisted so follow-up / takeover after host restart keeps the original permission policy. */
  dangerousMode?: boolean;
  /** Truncated initial prompt sent by Router so users can inspect what was dispatched. */
  promptPreview?: string;
  stepCount: number;
  /** Monotonically increasing step counter so UI can detect new steps even after MAX_STEPS eviction. */
  stepSeq?: number;
  currentTool?: string;
  /** Only the model reported by the responding agent. */
  model?: string;
  device?: string;
  /** Structured tool/lifecycle steps for semantic timeline rendering. */
  steps?: StructuredWorkerStep[];
  /** Actions soft-denied by headless permission policy (e.g. AGY denied_actions). */
  deniedActions?: string[];
  /** Contextual prompt excerpt when waiting on human approval (`needs_attention`). */
  attentionPrompt?: string;
  /** Hook history retained separately when logLines contains the raw PTY tail. */
  progressLines?: string[];
  summaryLine: string;
  finalResult?: string;
  error?: string;
  logLines: string[];
}

const MAX_COMPLETION_RESULT_CHARS = 3600;
const MAX_BATCH_ITEM_CHARS = 2200;

function formatWorkerAgentLabel(agentType: WorkerAgentType): string {
  return agentType === 'claude-code'
    ? 'Claude Code'
    : agentType === 'agy'
      ? 'Antigravity (agy)'
      : 'Codex';
}

function formatSnapshotBody(snapshot: StructuredWorkerSnapshot, maxChars: number): string {
  const rawBody =
    snapshot.state === 'error'
      ? snapshot.error || snapshot.summaryLine || 'Worker exited with an error.'
      : snapshot.finalResult || snapshot.logLines.slice(-12).join('\n') || snapshot.summaryLine || 'Completed.';
  return rawBody.length > maxChars ? `${rawBody.slice(0, maxChars)}\n…[truncated]` : rawBody;
}

/**
 * Build a concise system-injected follow-up prompt that wakes up the Router
 * agent when an asynchronous worker finishes, ends a turn, or fails.
 */
export function formatWorkerCompletionPrompt(snapshot: StructuredWorkerSnapshot): string {
  const agentLabel = formatWorkerAgentLabel(snapshot.agentType);
  const durationSec = snapshot.finishedAt
    ? Math.max(1, Math.round((snapshot.finishedAt - snapshot.startedAt) / 1000))
    : undefined;
  const isTurnEnd = Boolean(snapshot.interactive && snapshot.state === 'idle');
  const statusTag = isTurnEnd ? 'turn_ended (idle)' : snapshot.state;
  const metaParts = [
    `status: ${statusTag}`,
    snapshot.stepCount > 0 ? `${snapshot.stepCount} steps` : null,
    durationSec !== undefined ? `${durationSec}s` : null,
  ].filter(Boolean);

  const verb = isTurnEnd ? 'ended a turn' : 'finished';
  const body = formatSnapshotBody(snapshot, MAX_COMPLETION_RESULT_CHARS);

  return [
    `[Worker Event] ${agentLabel} ("${snapshot.title}", dispatchId: ${snapshot.dispatchId}, ptySessionId: ${snapshot.ptySessionId}) ${verb} (${metaParts.join(' · ')}).`,
    '',
    body,
    '',
    isTurnEnd
      ? 'Verify whether this worker actually finished the full requested task and verification. If it only proposed a plan, asked for confirmation, or skipped verification, push it to finish via worker_send without reporting early completion to the user; if it failed, diagnose and retry; only synthesize a final reply to the user once the work is genuinely complete.'
      : 'Actively verify and decide the next step: if this worker failed or left incomplete steps, diagnose the cause and retry via worker_send / worker_dispatch before escalating; if all work is verified complete, synthesize a crisp final response with key outcomes.',
  ].join('\n');
}

/**
 * Build a consolidated wake-up prompt for a batch of workers dispatched in the
 * same Router turn (either when all workers settle or on the 3-minute partial timeout).
 */
export function formatWorkerBatchCompletionPrompt(
  completed: readonly StructuredWorkerSnapshot[],
  stillRunning: readonly StructuredWorkerSnapshot[] = [],
  options: { partialTimeout?: boolean } = {},
): string {
  if (completed.length === 1 && stillRunning.length === 0 && !options.partialTimeout) {
    return formatWorkerCompletionPrompt(completed[0]);
  }
  const perItemBudget = Math.max(800, Math.min(MAX_BATCH_ITEM_CHARS, Math.floor(6400 / Math.max(1, completed.length))));
  const header = options.partialTimeout
    ? `[Worker Batch Update] ${completed.length} worker(s) settled before the 3-minute partial report threshold; ${stillRunning.length} worker(s) still running.`
    : `[Worker Batch Complete] All ${completed.length} newly settled worker(s) in this batch have finished.`;

  const blocks = completed.map((snap) => {
    const label = formatWorkerAgentLabel(snap.agentType);
    const statusTag = snap.interactive && snap.state === 'idle' ? 'turn_ended (idle)' : snap.state;
    const body = formatSnapshotBody(snap, perItemBudget);
    return [
      `### ${label} — "${snap.title}" (${snap.ptySessionId}, status: ${statusTag})`,
      body,
    ].join('\n');
  });

  const runningBlock =
    stillRunning.length > 0
      ? [
          '### Still Running',
          ...stillRunning.map(
            (snap) =>
              `- ${formatWorkerAgentLabel(snap.agentType)} ("${snap.title}", ${snap.ptySessionId}, status: ${snap.state}): ${snap.currentTool || snap.summaryLine || 'running'}`,
          ),
        ].join('\n')
      : '';

  const instruction = options.partialTimeout
    ? 'Report the completed results concisely to the user and note which worker(s) are still running (they will report automatically when done; do not repeat already-reported findings later). If any settled worker stopped early without completing its task or verification, push it via worker_send.'
    : 'Verify that every worker actually completed its full task and verification (if any interactive worker ended a turn early with only a plan or question, push it via worker_send instead of reporting early completion). Once verified, synthesize ONE crisp final response covering all outcomes without repeating earlier updates.';

  return [header, '', ...blocks, ...(runningBlock ? ['', runningBlock] : []), '', instruction].join('\n');
}

export const STRUCTURED_WORKER_SNAPSHOT_PREFIX = '__PULSE_WORKER_SNAPSHOT__:';

export function encodeStructuredWorkerSnapshot(snapshot: StructuredWorkerSnapshot): string {
  return `${STRUCTURED_WORKER_SNAPSHOT_PREFIX}${JSON.stringify(snapshot)}`;
}

export function decodeStructuredWorkerSnapshot(raw: string | undefined): StructuredWorkerSnapshot | null {
  if (!raw || !raw.startsWith(STRUCTURED_WORKER_SNAPSHOT_PREFIX)) return null;
  try {
    const parsed = JSON.parse(raw.slice(STRUCTURED_WORKER_SNAPSHOT_PREFIX.length));
    if (
      parsed &&
      typeof parsed === 'object' &&
      (parsed.mode === 'structured' || parsed.mode === 'terminal') &&
      typeof parsed.ptySessionId === 'string'
    ) {
      return parsed as StructuredWorkerSnapshot;
    }
  } catch {
    // Fall back to plain terminal scrollback parsing.
  }
  return null;
}

export interface StructuredWorkerArgsInput {
  agentType: WorkerAgentType;
  cliSessionId?: string;
  codexSessionId?: string;
  resume?: boolean;
  dangerousMode?: boolean;
  commandOverride?: string;
}

export function buildStructuredWorkerSpec(input: StructuredWorkerArgsInput): {
  command: string;
  args: string[];
} {
  const command = input.commandOverride?.trim() || getWorkerCliCommand(input.agentType);
  if (input.agentType === 'claude-code') {
    const args = ['-p', '--output-format', 'stream-json', '--verbose'];
    if (input.resume && input.cliSessionId) {
      args.push('--resume', input.cliSessionId);
    } else if (input.cliSessionId) {
      args.push('--session-id', input.cliSessionId);
    }
    if (input.dangerousMode) {
      args.push('--dangerously-skip-permissions');
    }
    return { command, args };
  }
  if (input.agentType === 'agy') {
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
    if (input.resume && input.cliSessionId) {
      args.push('--conversation', input.cliSessionId);
    }
    if (input.dangerousMode) {
      args.push('--dangerously-skip-permissions');
    }
    return { command, args };
  }
  const args =
    input.resume && input.codexSessionId
      ? ['exec', 'resume', input.codexSessionId, '--json', '--skip-git-repo-check']
      : ['exec', '--json', '--skip-git-repo-check'];
  if (input.dangerousMode) {
    args.push('--dangerously-bypass-approvals-and-sandbox');
  }
  args.push('-');
  return { command, args };
}

export type StructuredWorkerDelta =
  | { kind: 'model'; model: string }
  | { kind: 'session'; sessionId: string }
  | { kind: 'tool_start'; toolName: string; detail?: string }
  | { kind: 'tool_end'; toolName?: string; failed?: boolean; detail?: string; durationMs?: number }
  | { kind: 'thinking'; text: string }
  | { kind: 'text'; text: string }
  | { kind: 'result'; text: string; isError?: boolean; deniedActions?: string[] }
  | { kind: 'error'; message: string };

const TOOL_DETAIL_KEYS = [
  // Commands (Claude Code / Codex / AGY PascalCase)
  'command',
  'CommandLine',
  'cmd',
  'script',
  // File & directory paths (Claude Code / Codex / AGY)
  'file_path',
  'AbsolutePath',
  'TargetFile',
  'FilePath',
  'Path',
  'path',
  'SearchPath',
  'DirectoryPath',
  'SearchDirectory',
  'TargetDirectory',
  // Search / web queries
  'pattern',
  'Pattern',
  'query',
  'Query',
  'url',
  'Url',
] as const;

function compactToolDetail(input: unknown): string | undefined {
  let rec: Record<string, unknown> | null = null;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          rec = parsed as Record<string, unknown>;
        }
      } catch {
        return undefined;
      }
    }
  } else if (input && typeof input === 'object' && !Array.isArray(input)) {
    rec = input as Record<string, unknown>;
  }
  if (!rec) return undefined;

  let raw: string | undefined;
  let isPathKey = false;
  for (const key of TOOL_DETAIL_KEYS) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim()) {
      raw = val;
      isPathKey = /path|file|dir/i.test(key);
      break;
    }
  }
  if (!raw) return undefined;
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (clean.length <= 72) return clean;
  if (isPathKey) {
    const parts = clean.split(/[\\/]/).filter(Boolean);
    if (parts.length >= 2) {
      const tail = parts.slice(-2).join('/');
      if (tail.length <= 68) return `…/${tail}`;
    }
  }
  return `${clean.slice(0, 70)}…`;
}

function extractDeniedActions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      out.push(item.trim());
    } else if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      const label =
        (typeof rec.tool_name === 'string' && rec.tool_name) ||
        (typeof rec.tool === 'string' && rec.tool) ||
        (typeof rec.name === 'string' && rec.name) ||
        (typeof rec.action === 'string' && rec.action) ||
        (typeof rec.reason === 'string' && rec.reason) ||
        '';
      if (label.trim()) out.push(label.trim());
    }
  }
  return out;
}

function extractReasoningText(rec: Record<string, unknown>): string {
  if (typeof rec.text === 'string' && rec.text.trim()) return rec.text.trim();
  if (Array.isArray(rec.summary)) {
    const parts: string[] = [];
    for (const entry of rec.summary) {
      if (typeof entry === 'string' && entry.trim()) {
        parts.push(entry.trim());
      } else if (entry && typeof entry === 'object') {
        const text = (entry as Record<string, unknown>).text;
        if (typeof text === 'string' && text.trim()) parts.push(text.trim());
      }
    }
    return parts.join('\n').trim();
  }
  return '';
}

/**
 * Parse a single JSONL line from headless Claude Code (`--output-format stream-json`),
 * Antigravity CLI (`agy --output-format stream-json`), or Codex (`codex exec --json`)
 * into normalized worker deltas.
 */
export function parseStructuredWorkerJsonlLine(
  agentType: WorkerAgentType,
  rawLine: string,
): StructuredWorkerDelta[] {
  const trimmed = rawLine.trim();
  if (!trimmed || !trimmed.startsWith('{')) return [];
  let event: Record<string, unknown>;
  try {
    event = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return [];
  }

  const deltas: StructuredWorkerDelta[] = [];

  if (agentType === 'claude-code') {
    if (typeof event.session_id === 'string' && event.session_id) {
      deltas.push({ kind: 'session', sessionId: event.session_id });
    }
    if (event.type === 'assistant') {
      const msg = event.message as { content?: unknown; model?: unknown } | undefined;
      if (typeof msg?.model === 'string' && msg.model.trim() && msg.model !== '<synthetic>') {
        deltas.push({ kind: 'model', model: msg.model.trim() });
      }
      if (Array.isArray(msg?.content)) {
        for (const block of msg.content) {
          if (!block || typeof block !== 'object') continue;
          const b = block as Record<string, unknown>;
          if (b.type === 'tool_use') {
            deltas.push({
              kind: 'tool_start',
              toolName: String(b.name ?? 'tool'),
              detail: compactToolDetail(b.input),
            });
          } else if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim()) {
            deltas.push({ kind: 'thinking', text: b.thinking.trim() });
          } else if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
            deltas.push({ kind: 'text', text: b.text.trim() });
          }
        }
      }
    } else if (event.type === 'user') {
      const msg = event.message as { content?: unknown } | undefined;
      if (Array.isArray(msg?.content)) {
        for (const block of msg.content) {
          if (block && typeof block === 'object' && (block as Record<string, unknown>).type === 'tool_result') {
            deltas.push({ kind: 'tool_end', failed: Boolean((block as Record<string, unknown>).is_error) });
          }
        }
      }
    } else if (event.type === 'result') {
      const text = typeof event.result === 'string' ? event.result.trim() : '';
      deltas.push({ kind: 'result', text, isError: Boolean(event.is_error) });
    }
    return deltas;
  }

  if (agentType === 'agy') {
    const topConvId = typeof event.conversation_id === 'string' ? event.conversation_id : '';
    if (topConvId) {
      deltas.push({ kind: 'session', sessionId: topConvId });
    }
    if (event.event === 'init') {
      const initObj =
        event.init && typeof event.init === 'object'
          ? (event.init as Record<string, unknown>)
          : null;
      if (!topConvId && typeof initObj?.conversation_id === 'string' && initObj.conversation_id) {
        deltas.push({ kind: 'session', sessionId: initObj.conversation_id });
      }
      const initModel =
        (typeof initObj?.model === 'string' && initObj.model.trim()) ||
        (typeof event.model === 'string' && event.model.trim()) ||
        '';
      if (initModel) {
        deltas.push({ kind: 'model', model: initModel });
      }
    } else if (event.event === 'step_update') {
      const step =
        event.step_update && typeof event.step_update === 'object'
          ? (event.step_update as Record<string, unknown>)
          : null;
      if (step) {
        if (!topConvId && typeof step.conversation_id === 'string' && step.conversation_id) {
          deltas.push({ kind: 'session', sessionId: step.conversation_id });
        }
        if (typeof step.model === 'string' && step.model.trim()) {
          deltas.push({ kind: 'model', model: step.model.trim() });
        }
        const stepType = typeof step.step_type === 'string' ? step.step_type : '';
        if (stepType === 'thought' || stepType === 'thinking') {
          const thought =
            (typeof step.text_delta === 'string' && step.text_delta.trim()) ||
            (typeof step.thought === 'string' && step.thought.trim()) ||
            (typeof step.content === 'string' && step.content.trim()) ||
            '';
          if (thought) {
            deltas.push({ kind: 'thinking', text: thought });
          }
        } else if (stepType === 'agent_response' && typeof step.text_delta === 'string' && step.text_delta.trim()) {
          deltas.push({ kind: 'text', text: step.text_delta.trim() });
        } else if (stepType === 'tool') {
          const toolInfo =
            step.tool_info && typeof step.tool_info === 'object'
              ? (step.tool_info as Record<string, unknown>)
              : null;
          const toolName =
            (typeof step.tool_name === 'string' && step.tool_name) ||
            (typeof toolInfo?.name === 'string' && toolInfo.name) ||
            'tool';
          const detail = compactToolDetail(toolInfo?.parameters ?? toolInfo?.args);
          if (step.state === 'ACTIVE') {
            deltas.push({
              kind: 'tool_start',
              toolName,
              detail,
            });
          } else if (step.state === 'DONE') {
            const durationMs =
              typeof step.duration_seconds === 'number' && Number.isFinite(step.duration_seconds)
                ? Math.max(0, Math.round(step.duration_seconds * 1000))
                : undefined;
            deltas.push({
              kind: 'tool_end',
              toolName,
              failed: Boolean(toolInfo?.error),
              ...(detail ? { detail } : {}),
              ...(durationMs !== undefined ? { durationMs } : {}),
            });
          }
        }
      }
    } else if (event.event === 'result') {
      const resultObj =
        event.result && typeof event.result === 'object'
          ? (event.result as Record<string, unknown>)
          : null;
      if (!topConvId && typeof resultObj?.conversation_id === 'string' && resultObj.conversation_id) {
        deltas.push({ kind: 'session', sessionId: resultObj.conversation_id });
      }
      if (typeof resultObj?.model === 'string' && resultObj.model.trim()) {
        deltas.push({ kind: 'model', model: resultObj.model.trim() });
      }
      const status = typeof resultObj?.status === 'string' ? resultObj.status.toUpperCase() : 'SUCCESS';
      const isError = status !== 'SUCCESS';
      const deniedActions = extractDeniedActions(resultObj?.denied_actions);
      const text =
        typeof resultObj?.response === 'string' && resultObj.response.trim()
          ? resultObj.response.trim()
          : typeof resultObj?.error === 'string'
            ? resultObj.error.trim()
            : '';
      deltas.push({
        kind: 'result',
        text,
        isError,
        ...(deniedActions.length > 0 ? { deniedActions } : {}),
      });
    }
    return deltas;
  }

  // Codex JSONL dialects (`thread.started` / `item.*` and legacy `msg` form)
  if (typeof event.thread_id === 'string' && event.thread_id) {
    deltas.push({ kind: 'session', sessionId: event.thread_id });
  }
  const item = event.item && typeof event.item === 'object' ? (event.item as Record<string, unknown>) : null;
  if (event.type === 'item.completed' && item?.type === 'agent_message' && typeof item.model === 'string' && item.model.trim()) {
    deltas.push({ kind: 'model', model: item.model.trim() });
  }
  if (event.type === 'item.started' && item) {
    const itemType = String(item.type ?? '');
    if (itemType === 'command_execution') {
      deltas.push({ kind: 'tool_start', toolName: 'Bash', detail: compactToolDetail(item) });
    } else if (itemType === 'file_change') {
      deltas.push({ kind: 'tool_start', toolName: 'ApplyPatch' });
    } else if (itemType === 'mcp_tool_call' || itemType === 'web_search') {
      deltas.push({ kind: 'tool_start', toolName: itemType, detail: compactToolDetail(item) });
    }
  } else if (event.type === 'item.completed' && item) {
    const itemType = String(item.type ?? '');
    if (itemType === 'reasoning') {
      const thought = extractReasoningText(item);
      if (thought) deltas.push({ kind: 'thinking', text: thought });
    } else if (itemType === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
      deltas.push({ kind: 'text', text: item.text.trim() });
    } else if (
      itemType === 'command_execution' ||
      itemType === 'file_change' ||
      itemType === 'mcp_tool_call' ||
      itemType === 'web_search'
    ) {
      const toolName =
        itemType === 'command_execution'
          ? 'Bash'
          : itemType === 'file_change'
            ? 'ApplyPatch'
            : itemType;
      const failed = item.status === 'failed' || (typeof item.exit_code === 'number' && item.exit_code !== 0);
      deltas.push({ kind: 'tool_end', toolName, failed });
    }
  } else if (event.type === 'turn.completed') {
    deltas.push({ kind: 'result', text: '', isError: false });
  } else if (event.type === 'error' || event.type === 'turn.failed') {
    const msg =
      typeof event.message === 'string'
        ? event.message
        : typeof (event.error as Record<string, unknown> | undefined)?.message === 'string'
          ? String((event.error as Record<string, unknown>).message)
          : 'Codex worker failed';
    deltas.push({ kind: 'error', message: msg });
  }
  return deltas;
}

export type WorkerTranscriptDelta = Extract<
  StructuredWorkerDelta,
  { kind: 'thinking' | 'text' | 'tool_start' | 'tool_end' }
>;

function normalizeCodexRolloutToolName(rawName: string): string {
  if (rawName === 'shell_command' || rawName === 'exec_command' || rawName === 'shell') return 'Bash';
  if (rawName === 'apply_patch') return 'ApplyPatch';
  return rawName;
}

/**
 * Parse a single JSONL line from an on-disk interactive worker transcript file
 * into live `thinking`, `text`, and (for Codex rollout files that lack
 * PreToolUse/PostToolUse hooks) `tool_start`/`tool_end` deltas.
 */
export function parseWorkerTranscriptJsonlLine(
  agentType: WorkerAgentType,
  rawLine: string,
): WorkerTranscriptDelta[] {
  const trimmed = rawLine.trim();
  if (!trimmed || !trimmed.startsWith('{')) return [];
  let row: Record<string, unknown>;
  try {
    row = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return [];
  }

  const out: WorkerTranscriptDelta[] = [];

  if (agentType === 'claude-code') {
    if (row.type !== 'assistant') return out;
    const msg = row.message as { content?: unknown } | undefined;
    if (!Array.isArray(msg?.content)) return out;
    for (const block of msg.content) {
      if (!block || typeof block !== 'object') continue;
      const b = block as Record<string, unknown>;
      if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim()) {
        out.push({ kind: 'thinking', text: b.thinking.trim() });
      } else if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
        out.push({ kind: 'text', text: b.text.trim() });
      }
    }
    return out;
  }

  if (agentType === 'agy') {
    if (row.source !== 'MODEL' || typeof row.content !== 'string') return out;
    const content = row.content.trim();
    if (!content) return out;
    if (row.type === 'THOUGHT') {
      out.push({ kind: 'thinking', text: content });
    } else if (row.type === 'PLANNER_RESPONSE') {
      out.push({ kind: 'text', text: content });
    }
    return out;
  }

  // Codex on-disk session rollout JSONL
  if (row.type === 'response_item' && row.payload && typeof row.payload === 'object') {
    const payload = row.payload as Record<string, unknown>;
    if (payload.type === 'reasoning') {
      const thought = extractReasoningText(payload);
      if (thought) out.push({ kind: 'thinking', text: thought });
    } else if (payload.type === 'message' && payload.role === 'assistant' && Array.isArray(payload.content)) {
      for (const block of payload.content) {
        if (!block || typeof block !== 'object') continue;
        const text = (block as Record<string, unknown>).text;
        if (typeof text === 'string' && text.trim()) {
          out.push({ kind: 'text', text: text.trim() });
        }
      }
    } else if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
      const rawName = typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : 'tool';
      const detail = compactToolDetail(payload.arguments ?? payload.input);
      out.push({
        kind: 'tool_start',
        toolName: normalizeCodexRolloutToolName(rawName),
        ...(detail ? { detail } : {}),
      });
    } else if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
      out.push({ kind: 'tool_end' });
    }
    return out;
  }
  for (const delta of parseStructuredWorkerJsonlLine('codex', rawLine)) {
    if (delta.kind === 'thinking' || delta.kind === 'text') {
      out.push(delta);
    }
  }
  return out;
}

export interface WorkerOutputSummary {
  state: WorkerLiveState;
  summaryLine: string;
  tailLines: string[];
}

const DECORATIVE_LINE_RE =
  /^[\s─━│┃┌┐└┘├┤┬┴┼╭╮╰╯═║╔╗╚╝╠╣╦╩╬⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⠁⠂⠄⡀⢀⠠⠐⠈·•*+=-]+$/;
const NEEDS_ATTENTION_RE =
  /do you trust|yes,\s*proceed|allow once|allow always|waiting for approval|approval required|\bapprove\b(?!d\b)|proceed\?|\[y\/n\]|\(y\/n\)|press enter to|waiting for permission|confirm to continue/i;
const AUTO_APPROVED_STATUS_RE = /\bauto[- ]approved\b/i;
const FATAL_ERROR_RE =
  /command not found|enoent|authentication failed|invalid api key|unauthorized|permission denied|fatal error|syntax error/i;
const IDLE_PROMPT_RE = /^(?:[❯›>$]|(?:claude|codex|agy)>)\s*$/i;
const IDLE_FOOTER_RE = /(?:worked for \d+[smh]|waiting for input)/im;

/**
 * Extract clean readable lines and infer real-time worker lifecycle state from
 * raw PTY scrollback so both the Router LLM and Chat Worker Card stay accurate.
 */
export function summarizeWorkerTerminalOutput(
  rawOutput: string,
  alive: boolean,
  maxTailLines = 10,
): WorkerOutputSummary {
  const cleaned = stripAnsiControlChars(rawOutput ?? '');
  const lines: string[] = [];
  for (const rawLine of cleaned.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (DECORATIVE_LINE_RE.test(trimmed)) continue;
    if (lines[lines.length - 1] === trimmed) continue;
    lines.push(trimmed);
  }

  const tailLines = lines.slice(-Math.max(1, maxTailLines));
  const recentLines = tailLines.slice(-6);
  const recentWindow = recentLines.join('\n');
  const attentionWindow = recentLines
    .filter((line) => !AUTO_APPROVED_STATUS_RE.test(line))
    .join('\n');
  const lastLine = tailLines[tailLines.length - 1] ?? '';
  const trailingLines = tailLines.slice(-5);
  const meaningfulLine =
    [...tailLines]
      .reverse()
      .find((line) => !IDLE_PROMPT_RE.test(line) && !IDLE_FOOTER_RE.test(line)) ?? lastLine;
  const summaryLine =
    meaningfulLine.length > 120 ? `${meaningfulLine.slice(0, 118)}…` : meaningfulLine;

  if (!alive) {
    const state: WorkerLiveState = FATAL_ERROR_RE.test(recentWindow) ? 'error' : 'exited';
    return { state, summaryLine, tailLines };
  }
  if (tailLines.length === 0) {
    return { state: 'starting', summaryLine: '', tailLines: [] };
  }
  if (NEEDS_ATTENTION_RE.test(attentionWindow)) {
    return { state: 'needs_attention', summaryLine, tailLines };
  }
  if (FATAL_ERROR_RE.test(tailLines.slice(-3).join('\n'))) {
    return { state: 'error', summaryLine, tailLines };
  }
  if (
    trailingLines.some((line) => IDLE_PROMPT_RE.test(line)) ||
    IDLE_FOOTER_RE.test(trailingLines.join('\n'))
  ) {
    return { state: 'idle', summaryLine, tailLines };
  }
  return { state: 'running', summaryLine, tailLines };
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

/**
 * Build concise Router Agent policy for worker dispatch vs direct execution,
 * plus the compact roster of existing workers in this session so the Router
 * reuses them via `worker_send` instead of spawning duplicate workers.
 */
export function buildWorkerRoutingPromptGuidance(
  userText: string,
  existingWorkers: readonly Pick<
    StructuredWorkerSnapshot,
    'ptySessionId' | 'agentType' | 'title' | 'state' | 'startedAt' | 'updatedAt' | 'controlOwner' | 'summaryLine'
  >[] = [],
): string {
  const sections: string[] = [
    [
      '## Coding Worker Routing & Reuse Policy',
      '- Handle small tasks directly (quick reads, single-file edits, minor CSS/UI tweaks, simple commands, questions) with built-in tools; do NOT call `worker_dispatch`.',
      '- Call `worker_dispatch` only when the user explicitly requests/mentions Claude Code, Codex, or Antigravity (agy), or for genuinely heavy multi-file / long-running / parallel coding tasks.',
      '- Before calling `worker_dispatch`, check existing workers in this session: for related follow-up work, reuse an existing completed/idle worker via `worker_send` (automatic `--resume`) instead of spawning a new one.',
      '- In every `worker_dispatch` prompt, state concrete Done Criteria and instruct the worker to complete investigation, implementation, and verification end-to-end without stopping early to ask for confirmation unless genuinely blocked.',
    ].join('\n'),
  ];

  if (existingWorkers.length > 0) {
    const recent = [...existingWorkers]
      .sort((a, b) => (b.updatedAt ?? b.startedAt) - (a.updatedAt ?? a.startedAt))
      .slice(0, 16);
    const rows = recent.map((w) => {
      const ownerTag = w.controlOwner === 'user' ? ', user-takeover' : '';
      const hint = w.summaryLine ? ` — ${w.summaryLine.slice(0, 80)}` : '';
      return `- \`${w.ptySessionId}\` (${w.agentType}, ${w.state}${ownerTag}): "${w.title}"${hint}`;
    });
    sections.push(
      ['## Existing Workers in This Session (prefer `worker_send` to reuse)', ...rows].join('\n'),
    );
  }

  const mentionGuidance = buildWorkerMentionPromptGuidance(userText);
  if (mentionGuidance) sections.push(mentionGuidance);
  return sections.join('\n\n');
}
