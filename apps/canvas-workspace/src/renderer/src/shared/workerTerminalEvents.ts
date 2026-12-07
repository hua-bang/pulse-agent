export interface WorkerTerminalTarget {
  dispatchId: string;
  ptySessionId: string;
  agentType: string;
  title: string;
  cwd?: string;
  cliSessionId?: string;
  codexSessionMarker?: string;
  workspaceId?: string;
}

const OPEN_WORKER_TERMINAL_EVENT = 'pulse:open-worker-terminal';

export function isMobileH5Viewport(): boolean {
  return typeof window !== 'undefined' && window.innerWidth <= 768;
}

export function requestOpenWorkerTerminal(target: WorkerTerminalTarget): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<WorkerTerminalTarget>(OPEN_WORKER_TERMINAL_EVENT, { detail: target }),
  );
}

export function onOpenWorkerTerminal(handler: (target: WorkerTerminalTarget) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<WorkerTerminalTarget>).detail;
    if (detail?.ptySessionId) handler(detail);
  };
  window.addEventListener(OPEN_WORKER_TERMINAL_EVENT, listener);
  return () => window.removeEventListener(OPEN_WORKER_TERMINAL_EVENT, listener);
}
