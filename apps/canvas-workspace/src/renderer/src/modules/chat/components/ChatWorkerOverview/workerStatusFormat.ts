import type { WorkerOverviewEntry, WorkerOverviewState } from './context';

export function getWorkerStopNotice(status: WorkerOverviewEntry['stopStatus'], zh: boolean) {
  if (status === 'pending') return zh ? '等待停止确认' : 'Awaiting stop confirmation';
  if (status === 'failed') return zh ? '停止请求失败' : 'Stop request failed';
  if (status === 'unconfirmed') return zh ? '停止未确认' : 'Stop unconfirmed';
  return '';
}

export const WORKER_ACTIVE_STATES = new Set<WorkerOverviewState>([
  'starting',
  'running',
  'needs_attention',
]);

export const WORKER_TERMINAL_STATES = new Set<WorkerOverviewState>([
  'completed',
  'stopped',
  'exited',
  'error',
]);

export function getWorkerStateRank(state: WorkerOverviewState): number {
  if (state === 'needs_attention') return 0;
  if (state === 'running') return 1;
  if (state === 'starting') return 2;
  if (state === 'unknown') return 4;
  return 3;
}

export function isLiveWorkerTerminal(entry: {
  mode?: 'structured' | 'terminal';
  finishedAt?: number;
  state?: WorkerOverviewState;
}): boolean {
  return (
    entry.mode === 'terminal' &&
    entry.finishedAt === undefined &&
    entry.state !== 'exited' &&
    entry.state !== 'stopped'
  );
}

export function formatShortSession(
  agentType: string,
  cliSessionId?: string,
  codexSessionId?: string,
): string | undefined {
  const id = agentType === 'codex' ? codexSessionId : cliSessionId;
  if (!id) return undefined;
  return id.length > 8 ? `${id.slice(0, 8)}…` : id;
}

export function getWorkerTurnStartAt(entry?: {
  startedAt?: number;
  turnStartedAt?: number;
  steps?: ReadonlyArray<{ kind?: string; speaker?: string; startedAt?: number }>;
}): number | undefined {
  if (!entry) return undefined;
  if (typeof entry.turnStartedAt === 'number' && entry.turnStartedAt > 0) {
    return entry.turnStartedAt;
  }
  const steps = entry.steps;
  if (steps?.length) {
    for (let i = steps.length - 1; i >= 0; i--) {
      const step = steps[i];
      if (
        (step.speaker === 'user' || step.kind === 'followup') &&
        typeof step.startedAt === 'number' &&
        step.startedAt > 0
      ) {
        return step.startedAt;
      }
    }
  }
  return entry.startedAt;
}

export function formatWorkerDuration(
  startedAt: number | undefined,
  finishedAt?: number,
  now = Date.now(),
): string | undefined {
  if (!startedAt) return undefined;
  const sec = Math.max(1, Math.round(((finishedAt ?? now) - startedAt) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`;
}

export function getWorkerStatusLabel(
  state: WorkerOverviewState,
  zh: boolean,
  stepCount: number,
  duration?: string,
  _mode?: 'structured' | 'terminal',
): string {
  const steps = stepCount > 0 ? (zh ? ` · ${stepCount} 步` : ` · ${stepCount} steps`) : '';
  const dur = duration ? ` · ${duration}` : '';
  switch (state) {
    case 'unavailable':
      return zh ? '状态未知' : 'Unknown';
    case 'unknown':
      return zh ? '同步中' : 'Syncing';
    case 'starting':
      return `${zh ? '启动中' : 'Starting'}${dur}`;
    case 'running':
      return `${zh ? '运行中' : 'Running'}${steps}${dur}`;
    case 'needs_attention':
      return zh ? '待确认' : 'Needs input';
    case 'idle':
      return zh ? '等待输入' : 'Ready';
    case 'completed':
      return `${zh ? '已完成' : 'Completed'}${steps}${dur}`;
    case 'stopped':
      return zh ? '已停止' : 'Stopped';
    case 'exited':
      return zh ? '已结束' : 'Exited';
    case 'error':
      return zh ? '异常' : 'Error';
  }
}

export function getWorkerDisplayStatus(
  state: WorkerOverviewState,
  zh: boolean,
  interactiveRunningLabel?: string,
): string {
  return interactiveRunningLabel ?? getWorkerStatusLabel(state, zh, 0);
}

export function workerInlineSummary({
  failure,
  liveState,
  latestStep,
  progressLines,
  deniedActions,
  finalResult,
  zh,
}: {
  failure?: string;
  liveState: WorkerOverviewState;
  latestStep?: { label: string; detail: string };
  progressLines: string[];
  deniedActions?: string[];
  finalResult?: string;
  zh: boolean;
}) {
  if (failure) return failure;
  if (liveState === 'needs_attention') {
    return deniedActions?.length
      ? zh
        ? `权限受限：${deniedActions.slice(0, 2).join(', ')}`
        : `Blocked: ${deniedActions.slice(0, 2).join(', ')}`
      : zh
        ? '等待你的确认后继续'
        : 'Waiting for your confirmation';
  }
  if (WORKER_ACTIVE_STATES.has(liveState)) {
    if (latestStep) {
      return latestStep.detail ? `${latestStep.label} ${latestStep.detail}` : latestStep.label;
    }
    const fallback = progressLines.at(-1)?.replace(/^▶\s*/, '').trim();
    return fallback || (zh ? '执行中…' : 'Running…');
  }
  if (finalResult) {
    const compact = finalResult
      .replace(/[#*_`>\-\[\]()]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return compact.length > 96 ? `${compact.slice(0, 96)}…` : compact;
  }
  if (liveState === 'stopped') return zh ? '已手动停止' : 'Stopped';
  return undefined;
}

export function resolveWorkerTerminalOpenOverrides<
  T extends { cliSessionId?: string; codexSessionId?: string; cwd?: string },
>(
  card: T,
  source: Parameters<typeof isLiveWorkerTerminal>[0] & {
    cliSessionId?: string;
    codexSessionId?: string;
    cwd?: string;
  },
): T & { attachMode: 'attach' | 'spawn' } {
  return {
    ...card,
    cliSessionId: source.cliSessionId ?? card.cliSessionId,
    codexSessionId: source.codexSessionId ?? card.codexSessionId,
    cwd: source.cwd ?? card.cwd,
    attachMode: isLiveWorkerTerminal(source) ? 'attach' : 'spawn',
  };
}
