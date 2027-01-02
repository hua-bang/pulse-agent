import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { hasWorkerViews } from './useWorkerLayout';
import type {
  StructuredWorkerStep,
  WorkerControlOwner,
  WorkerLiveState,
} from '@pulse-coder/canvas-agent-tools/worker-dispatch';
import type { WorkerInputKind } from '../../../../../../shared/api/workspace-api';

export type { WorkerInputKind };
export type WorkerOverviewState = WorkerLiveState | 'unknown' | 'unavailable';
export type WorkerSyncState = 'live' | 'syncing' | 'reconnecting' | 'offline';

export interface WorkerOverviewEntry {
  dispatchId: string;
  sessionId?: string;
  interactive?: boolean;
  agentType: string;
  agentLabel: string;
  title: string;
  mode?: 'structured' | 'terminal';
  state: WorkerOverviewState;
  syncState?: WorkerSyncState;
  controlOwner?: WorkerControlOwner;
  stopStatus?: 'pending' | 'failed' | 'unconfirmed';
  startedAt?: number;
  turnStartedAt?: number;
  finishedAt?: number;
  stepCount?: number;
  stepSeq?: number;
  attentionPrompt?: string;
  summaryLine?: string;
  finalResult?: string;
  error?: string;
  progressLines?: string[];
  steps?: StructuredWorkerStep[];
  deniedActions?: string[];
  promptPreview?: string;
  resumable?: boolean;
  model?: string;
  device?: string;
  logLines?: string[];
  ptySessionId: string;
  cliSessionId?: string;
  codexSessionId?: string;
  cwd?: string;
  workspaceId?: string;
}

export interface WorkerOverviewCallbacks {
  onOpenTerminal?: () => void;
  onSendInput?: (text: string, submit?: boolean, kind?: WorkerInputKind) => Promise<void>;
  onStop?: () => void;
  onRefresh?: () => Promise<void>;
}

interface ChatWorkerOverviewActions {
  reportWorker: (entry: WorkerOverviewEntry, callbacks?: WorkerOverviewCallbacks | (() => void)) => void;
  removeWorker: (dispatchId: string) => void;
  locateWorker: (dispatchId: string) => void;
  openWorkerDetail: (dispatchId: string) => void;
  closeWorkerDetail: () => void;
  openWorkerTerminal: (dispatchId: string) => void;
  stopWorker: (dispatchId: string) => void;
  sendWorkerInput: (
    dispatchId: string,
    text: string,
    submit?: boolean,
    kind?: WorkerInputKind,
  ) => Promise<void>;
  refreshWorker: (dispatchId: string) => Promise<void>;
}

interface ChatWorkerOverviewState {
  entries: WorkerOverviewEntry[];
  activeDetailId: string | null;
  historyManaged: boolean;
}

const ChatWorkerOverviewStateContext = createContext<ChatWorkerOverviewState | null>(null);
const ChatWorkerOverviewActionsContext = createContext<ChatWorkerOverviewActions | null>(null);

function escapeAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

function sameLogs(a?: string[], b?: string[]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((line, index) => line === b[index]);
}

function sameSteps(a?: StructuredWorkerStep[], b?: StructuredWorkerStep[]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every(
    (step, index) =>
      step.id === b[index].id &&
      step.status === b[index].status &&
      step.detail === b[index].detail &&
      step.durationMs === b[index].durationMs,
  );
}

export const ChatWorkerOverviewProvider = ({
  rootRef,
  conversationKey,
  historyManaged = false,
  children,
}: {
  rootRef: RefObject<HTMLDivElement | null>;
  conversationKey?: string;
  historyManaged?: boolean;
  children: ReactNode;
}) => {
  const [entriesMap, setEntriesMap] = useState<Map<string, WorkerOverviewEntry>>(() => new Map());
  const [activeDetailId, setActiveDetailId] = useState<string | null>(null);
  const callbacksRef = useRef<Map<string, WorkerOverviewCallbacks>>(new Map());
  const flashTimersRef = useRef<Map<string, number>>(new Map());

  const prevConversationKeyRef = useRef(conversationKey);

  useEffect(() => {
    if (prevConversationKeyRef.current === conversationKey) return;
    prevConversationKeyRef.current = conversationKey;
    setEntriesMap(new Map());
    setActiveDetailId(null);
    callbacksRef.current.clear();
  }, [conversationKey]);

  useEffect(
    () => () => {
      for (const timer of flashTimersRef.current.values()) {
        window.clearTimeout(timer);
      }
      flashTimersRef.current.clear();
    },
    [],
  );

  const reportWorker = useCallback(
    (entry: WorkerOverviewEntry, callbacks?: WorkerOverviewCallbacks | (() => void)) => {
      if (!entry.dispatchId) return;
      if (typeof callbacks === 'function') {
        callbacksRef.current.set(entry.dispatchId, { onOpenTerminal: callbacks });
      } else if (callbacks) {
        callbacksRef.current.set(entry.dispatchId, callbacks);
      }
      setEntriesMap((prev) => {
        const existing = prev.get(entry.dispatchId);
        if (
          existing &&
          existing.state === entry.state &&
          existing.syncState === entry.syncState &&
          existing.controlOwner === entry.controlOwner &&
          existing.stopStatus === entry.stopStatus &&
          existing.mode === entry.mode &&
          existing.interactive === entry.interactive &&
          existing.sessionId === entry.sessionId &&
          existing.title === entry.title &&
          existing.agentLabel === entry.agentLabel &&
          existing.startedAt === entry.startedAt &&
          existing.turnStartedAt === entry.turnStartedAt &&
          existing.finishedAt === entry.finishedAt &&
          existing.stepCount === entry.stepCount &&
          existing.stepSeq === entry.stepSeq &&
          existing.attentionPrompt === entry.attentionPrompt &&
          existing.summaryLine === entry.summaryLine &&
          existing.finalResult === entry.finalResult &&
          existing.error === entry.error &&
          existing.ptySessionId === entry.ptySessionId &&
          existing.agentType === entry.agentType &&
          existing.workspaceId === entry.workspaceId &&
          existing.cwd === entry.cwd &&
          existing.cliSessionId === entry.cliSessionId &&
          existing.codexSessionId === entry.codexSessionId &&
          existing.resumable === entry.resumable &&
          existing.promptPreview === entry.promptPreview &&
          existing.model === entry.model &&
          existing.device === entry.device &&
          sameLogs(existing.progressLines, entry.progressLines) &&
          sameLogs(existing.logLines, entry.logLines) &&
          sameLogs(existing.deniedActions, entry.deniedActions) &&
          sameSteps(existing.steps, entry.steps)
        ) {
          return prev;
        }
        const next = new Map(prev);
        next.set(entry.dispatchId, entry);
        return next;
      });
    },
    [],
  );

  const removeWorker = useCallback((dispatchId: string) => {
    if (!dispatchId) return;
    callbacksRef.current.delete(dispatchId);
    setActiveDetailId((prev) => (prev === dispatchId ? null : prev));
    setEntriesMap((prev) => {
      if (!prev.has(dispatchId)) return prev;
      const next = new Map(prev);
      next.delete(dispatchId);
      return next;
    });
  }, []);

  /** Scroll to and flash the worker card in chat without triggering destructive terminal takeover. */
  const locateWorker = useCallback(
    (dispatchId: string) => {
      const container = rootRef.current;
      if (!container) return;
      const selector = `[data-worker-dispatch-id="${escapeAttrValue(dispatchId)}"]`;
      const el = container.querySelector<HTMLElement>(selector);
      if (!el) return;
      if (typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      el.classList.remove('chat-worker-card--located');
      void el.offsetWidth;
      el.classList.add('chat-worker-card--located');
      const prevTimer = flashTimersRef.current.get(dispatchId);
      if (prevTimer !== undefined) window.clearTimeout(prevTimer);
      flashTimersRef.current.set(
        dispatchId,
        window.setTimeout(() => {
          el.classList.remove('chat-worker-card--located');
          flashTimersRef.current.delete(dispatchId);
        }, 1200),
      );
    },
    [rootRef],
  );

  const openWorkerDetail = useCallback((dispatchId: string) => {
    setActiveDetailId(dispatchId);
    void callbacksRef.current.get(dispatchId)?.onRefresh?.();
  }, []);

  const closeWorkerDetail = useCallback(() => {
    setActiveDetailId(null);
  }, []);

  const openWorkerTerminal = useCallback((dispatchId: string) => {
    setActiveDetailId(null);
    callbacksRef.current.get(dispatchId)?.onOpenTerminal?.();
  }, []);

  const stopWorker = useCallback((dispatchId: string) => {
    callbacksRef.current.get(dispatchId)?.onStop?.();
  }, []);

  const sendWorkerInput = useCallback(
    async (dispatchId: string, text: string, submit = true, kind?: WorkerInputKind) => {
      const send = callbacksRef.current.get(dispatchId)?.onSendInput;
      if (!send && hasWorkerViews()) throw new Error('Worker unavailable');
      await send?.(text, submit, kind);
    },
    [],
  );

  const refreshWorker = useCallback(async (dispatchId: string) => {
    await callbacksRef.current.get(dispatchId)?.onRefresh?.();
  }, []);

  const entries = useMemo(() => Array.from(entriesMap.values()), [entriesMap]);
  const state = useMemo<ChatWorkerOverviewState>(
    () => ({ entries, activeDetailId, historyManaged }),
    [entries, activeDetailId, historyManaged],
  );
  const actions = useMemo<ChatWorkerOverviewActions>(
    () => ({
      reportWorker,
      removeWorker,
      locateWorker,
      openWorkerDetail,
      closeWorkerDetail,
      openWorkerTerminal,
      stopWorker,
      sendWorkerInput,
      refreshWorker,
    }),
    [
      closeWorkerDetail,
      locateWorker,
      openWorkerDetail,
      openWorkerTerminal,
      refreshWorker,
      removeWorker,
      reportWorker,
      sendWorkerInput,
      stopWorker,
    ],
  );

  return (
    <ChatWorkerOverviewActionsContext.Provider value={actions}>
      <ChatWorkerOverviewStateContext.Provider value={state}>
        {children}
      </ChatWorkerOverviewStateContext.Provider>
    </ChatWorkerOverviewActionsContext.Provider>
  );
};

export function useChatWorkerOverview(): {
  historyManaged: boolean;
  entries: WorkerOverviewEntry[];
  activeDetailId: string | null;
  locateWorker: (dispatchId: string) => void;
  openWorkerDetail: (dispatchId: string) => void;
  closeWorkerDetail: () => void;
  openWorkerTerminal: (dispatchId: string) => void;
  stopWorker: (dispatchId: string) => void;
  sendWorkerInput: (
    dispatchId: string,
    text: string,
    submit?: boolean,
    kind?: WorkerInputKind,
  ) => Promise<void>;
  refreshWorker: (dispatchId: string) => Promise<void>;
} | null {
  const state = useContext(ChatWorkerOverviewStateContext);
  const actions = useContext(ChatWorkerOverviewActionsContext);
  if (!state || !actions) return null;
  return {
    historyManaged: state.historyManaged,
    entries: state.entries,
    activeDetailId: state.activeDetailId,
    locateWorker: actions.locateWorker,
    openWorkerDetail: actions.openWorkerDetail,
    closeWorkerDetail: actions.closeWorkerDetail,
    openWorkerTerminal: actions.openWorkerTerminal,
    stopWorker: actions.stopWorker,
    sendWorkerInput: actions.sendWorkerInput,
    refreshWorker: actions.refreshWorker,
  };
}

export function useReportWorkerCard(
  entry: WorkerOverviewEntry,
  callbacks?: WorkerOverviewCallbacks | (() => void),
  enabled = true,
): void {
  const context = useContext(ChatWorkerOverviewActionsContext);
  const actions = enabled ? context : null;
  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks;

  const stableCallbacks = useMemo<WorkerOverviewCallbacks>(
    () => ({
      onOpenTerminal: () => {
        const cb = callbacksRef.current;
        if (typeof cb === 'function') cb();
        else cb?.onOpenTerminal?.();
      },
      onSendInput: async (text: string, submit = true, kind?: WorkerInputKind) => {
        const cb = callbacksRef.current;
        const send = typeof cb === 'function' ? undefined : cb?.onSendInput;
        if (!send && hasWorkerViews()) throw new Error('Worker unavailable');
        await send?.(text, submit, kind);
      },
      onStop: () => {
        const cb = callbacksRef.current;
        if (cb && typeof cb !== 'function') cb.onStop?.();
      },
      onRefresh: async () => {
        const cb = callbacksRef.current;
        if (cb && typeof cb !== 'function') await cb.onRefresh?.();
      },
    }),
    [],
  );

  useEffect(() => {
    if (!actions || !entry.dispatchId) return;
    actions.reportWorker(entry, stableCallbacks);
  }, [
    actions,
    entry.dispatchId,
    entry.agentType,
    entry.agentLabel,
    entry.title,
    entry.mode,
    entry.state,
    entry.syncState,
    entry.controlOwner,
    entry.stopStatus,
    entry.startedAt,
    entry.turnStartedAt,
    entry.finishedAt,
    entry.stepCount,
    entry.stepSeq,
    entry.attentionPrompt,
    entry.summaryLine,
    entry.finalResult,
    entry.error,
    entry.progressLines,
    entry.steps,
    entry.deniedActions,
    entry.promptPreview,
    entry.resumable,
    entry.model,
    entry.device,
    entry.logLines,
    entry.interactive,
    entry.sessionId,
    entry.ptySessionId,
    entry.cliSessionId,
    entry.codexSessionId,
    entry.cwd,
    entry.workspaceId,
    stableCallbacks,
  ]);

  useEffect(() => {
    if (!actions || !entry.dispatchId) return;
    return () => {
      actions.removeWorker(entry.dispatchId);
    };
  }, [actions, entry.dispatchId]);
}
