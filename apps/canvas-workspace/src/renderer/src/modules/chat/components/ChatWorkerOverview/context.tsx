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
import type { WorkerLiveState } from '@pulse-coder/canvas-agent-tools/worker-dispatch';

export interface WorkerOverviewEntry {
  dispatchId: string;
  agentType: string;
  agentLabel: string;
  title: string;
  state: WorkerLiveState;
  startedAt: number;
  finishedAt?: number;
  ptySessionId: string;
  workspaceId?: string;
}

interface ChatWorkerOverviewActions {
  reportWorker: (entry: WorkerOverviewEntry, onLocate?: () => void) => void;
  removeWorker: (dispatchId: string) => void;
  locateWorker: (dispatchId: string) => void;
}

const ChatWorkerOverviewEntriesContext = createContext<WorkerOverviewEntry[] | null>(null);
const ChatWorkerOverviewActionsContext = createContext<ChatWorkerOverviewActions | null>(null);

function escapeAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

export const ChatWorkerOverviewProvider = ({
  rootRef,
  conversationKey,
  children,
}: {
  rootRef: RefObject<HTMLDivElement | null>;
  conversationKey?: string;
  children: ReactNode;
}) => {
  const [entriesMap, setEntriesMap] = useState<Map<string, WorkerOverviewEntry>>(() => new Map());
  const locateCallbacksRef = useRef<Map<string, () => void>>(new Map());
  const flashTimersRef = useRef<Map<string, number>>(new Map());

  const prevConversationKeyRef = useRef(conversationKey);

  useEffect(() => {
    if (prevConversationKeyRef.current === conversationKey) return;
    prevConversationKeyRef.current = conversationKey;
    setEntriesMap(new Map());
    locateCallbacksRef.current.clear();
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

  const reportWorker = useCallback((entry: WorkerOverviewEntry, onLocate?: () => void) => {
    if (!entry.dispatchId) return;
    if (onLocate) {
      locateCallbacksRef.current.set(entry.dispatchId, onLocate);
    }
    setEntriesMap((prev) => {
      const existing = prev.get(entry.dispatchId);
      if (
        existing &&
        existing.state === entry.state &&
        existing.title === entry.title &&
        existing.agentLabel === entry.agentLabel &&
        existing.finishedAt === entry.finishedAt &&
        existing.ptySessionId === entry.ptySessionId
      ) {
        return prev;
      }
      const next = new Map(prev);
      next.set(entry.dispatchId, entry);
      return next;
    });
  }, []);

  const removeWorker = useCallback((dispatchId: string) => {
    if (!dispatchId) return;
    locateCallbacksRef.current.delete(dispatchId);
    setEntriesMap((prev) => {
      if (!prev.has(dispatchId)) return prev;
      const next = new Map(prev);
      next.delete(dispatchId);
      return next;
    });
  }, []);

  const locateWorker = useCallback(
    (dispatchId: string) => {
      locateCallbacksRef.current.get(dispatchId)?.();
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

  const entries = useMemo(() => Array.from(entriesMap.values()), [entriesMap]);
  const actions = useMemo<ChatWorkerOverviewActions>(
    () => ({ reportWorker, removeWorker, locateWorker }),
    [locateWorker, removeWorker, reportWorker],
  );

  return (
    <ChatWorkerOverviewActionsContext.Provider value={actions}>
      <ChatWorkerOverviewEntriesContext.Provider value={entries}>
        {children}
      </ChatWorkerOverviewEntriesContext.Provider>
    </ChatWorkerOverviewActionsContext.Provider>
  );
};

export function useChatWorkerOverview(): {
  entries: WorkerOverviewEntry[];
  locateWorker: (dispatchId: string) => void;
} | null {
  const entries = useContext(ChatWorkerOverviewEntriesContext);
  const actions = useContext(ChatWorkerOverviewActionsContext);
  if (!entries || !actions) return null;
  return { entries, locateWorker: actions.locateWorker };
}

export function useReportWorkerCard(entry: WorkerOverviewEntry, onLocate?: () => void): void {
  const actions = useContext(ChatWorkerOverviewActionsContext);
  const onLocateRef = useRef(onLocate);
  onLocateRef.current = onLocate;
  const stableLocate = useCallback(() => {
    onLocateRef.current?.();
  }, []);

  useEffect(() => {
    if (!actions || !entry.dispatchId) return;
    actions.reportWorker(entry, stableLocate);
  }, [
    actions,
    entry.dispatchId,
    entry.agentType,
    entry.agentLabel,
    entry.title,
    entry.state,
    entry.startedAt,
    entry.finishedAt,
    entry.ptySessionId,
    entry.workspaceId,
    stableLocate,
  ]);

  useEffect(() => {
    if (!actions || !entry.dispatchId) return;
    return () => {
      actions.removeWorker(entry.dispatchId);
    };
  }, [actions, entry.dispatchId]);
}
