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
  let active = true;
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<WorkerTerminalTarget>).detail;
    if (!detail?.ptySessionId) return;
    void (async () => {
      try {
        await window.canvasWorkspace?.pty?.resumeWorker?.({
          ptySessionId: detail.ptySessionId,
          agentType: detail.agentType,
          cwd: detail.cwd,
          workspaceId: detail.workspaceId,
          cliSessionId: detail.cliSessionId,
          codexSessionMarker: detail.codexSessionMarker,
        });
      } catch {
        // Fall through to terminal attach so any error is shown in the terminal.
      }
      if (active) handler(detail);
    })();
  };
  window.addEventListener(OPEN_WORKER_TERMINAL_EVENT, listener);
  return () => {
    active = false;
    window.removeEventListener(OPEN_WORKER_TERMINAL_EVENT, listener);
  };
}
