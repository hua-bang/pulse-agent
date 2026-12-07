import { stripAnsiControlChars, type WorkerAgentType } from './worker-dispatch.js';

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
 * Checks the active trailing prompt first so already-answered confirmation
 * questions higher up in scrollback are not misclassified as waiting_input.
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

  const lastLine = lines[lines.length - 1] ?? '';
  for (const pattern of IDLE_PROMPT_PATTERNS) {
    if (pattern.test(lastLine)) return 'idle';
  }

  const activePromptBlock = lines.slice(-3).join('\n');
  for (const pattern of WAITING_INPUT_PATTERNS) {
    if (pattern.test(activePromptBlock)) return 'waiting_input';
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
