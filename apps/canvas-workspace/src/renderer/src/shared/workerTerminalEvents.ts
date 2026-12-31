import type { WorkerInputIdentity } from '../../../shared/api/workspace-api';
export type { WorkerInputIdentity };
import type { AgentNodeData, CanvasNode } from '../../../shared/canvas';

export interface WorkerTerminalTarget {
  dispatchId: string;
  ptySessionId: string;
  agentType: string;
  title: string;
  cwd?: string;
  cliSessionId?: string;
  codexSessionId?: string;
  codexSessionMarker?: string;
  piSessionKey?: string;
  initialPrompt?: string;
  savedScrollback?: string;
  dangerousMode?: boolean;
  agentArgs?: string;
  isCanvasAgentNode?: boolean;
  workspaceId?: string;
  attachMode?: 'attach' | 'spawn';
  subscribe?: (
    id: string,
    onData: (data: string) => void,
    onExit: (code: number) => void,
    workspaceId?: string,
  ) => () => void;
}

export function nodeTerminalTarget(
  node: CanvasNode,
  workspaceId?: string,
): WorkerTerminalTarget | null {
  if (node.type !== 'agent' && node.type !== 'terminal') return null;
  const data = node.data as Partial<AgentNodeData> | undefined;
  if (
    node.type === 'agent' &&
    data?.viewMode === 'setup' &&
    !data?.scrollback &&
    data?.status !== 'running'
  ) {
    return null;
  }
  const rawSessionId = typeof data?.sessionId === 'string' ? data.sessionId.trim() : '';
  const ptySessionId = rawSessionId || (node.type === 'terminal' ? node.id : '');
  if (!ptySessionId) return null;
  const agentType = node.type === 'agent' ? data?.agentType || 'claude-code' : 'terminal';
  const rawPrompt = (data?.lastInitPrompt || data?.inlinePrompt || '').trim();
  return {
    dispatchId: node.id,
    ptySessionId,
    agentType,
    title: node.title || (node.type === 'agent' ? agentType : 'Terminal'),
    cwd: data?.cwd,
    ...(data?.cliSessionId ? { cliSessionId: data.cliSessionId } : {}),
    ...(data?.codexSessionId ? { codexSessionId: data.codexSessionId } : {}),
    ...(data?.piSessionKey ? { piSessionKey: data.piSessionKey } : {}),
    ...(rawPrompt ? { initialPrompt: rawPrompt } : {}),
    ...(data?.scrollback ? { savedScrollback: data.scrollback } : {}),
    ...(typeof data?.dangerousMode === 'boolean' ? { dangerousMode: data.dangerousMode } : {}),
    ...(data?.agentArgs ? { agentArgs: data.agentArgs } : {}),
    ...(node.type === 'agent' ? { isCanvasAgentNode: true } : {}),
    workspaceId,
    attachMode: node.type === 'terminal' ? 'spawn' : 'attach',
  };
}

const OPEN_WORKER_TERMINAL_EVENT = 'pulse:open-worker-terminal';

export function isMobileH5Viewport(): boolean {
  if (typeof window === 'undefined') return false;
  if (window.innerWidth <= 768) return true;
  return (
    Math.min(window.innerWidth, window.innerHeight) <= 768 &&
    Boolean(window.matchMedia?.('(pointer: coarse)').matches)
  );
}

export function canOpenWorkerTerminal(): boolean {
  if (typeof window === 'undefined') return false;
  const win = window as unknown as { canvasWorkspace?: { pty?: { workerRuntime?: boolean } } };
  return win.canvasWorkspace?.pty?.workerRuntime !== false;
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

// Both native IPC and Web can attach without spawning and acknowledge writes.
export interface WebWorkerPty {
  workerRuntime?: boolean;
  subscribe: NonNullable<WorkerTerminalTarget['subscribe']>;
  submitWorkerInput: (
    id: string,
    data: string,
    worker: WorkerInputIdentity,
    kind?: 'followup' | 'approval',
    workspaceId?: string,
  ) => Promise<'accepted' | 'rejected' | 'unknown'>;
}

export function isWebWorkerPty(pty: unknown): pty is WebWorkerPty {
  return (
    typeof pty === 'object' &&
    pty !== null &&
    'subscribe' in pty &&
    typeof pty.subscribe === 'function' &&
    'submitWorkerInput' in pty &&
    typeof pty.submitWorkerInput === 'function'
  );
}
