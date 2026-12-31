import {
  createContext,
  lazy,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { DockStore, type DockState } from './state/dock-store';
import { createDockSessionPersistence } from './state/dock-session-persistence';
import { createDockTerminalPersistence } from './state/dock-terminal-persistence';
import { createDockTabArchivePersistence } from './links/dock-tab-archive';
import type {
  AgentContextDomReviewComment,
  AgentContextDomSelectionRef,
  AgentContextTabRef,
} from '../../../../types';
import type { CanvasConfigScope, CanvasSkillEntry } from '../../../../types';
import { mcpAppTabId, skillTabId } from '../../../../shared/dock/dock-tab-ids';
import type { ChatDeliveryReceipt } from '../../../chat';
import {
  DockPortProvider,
  type DockActions,
  type DockCanvasHost,
} from '../../../../shared/dockPort';
import {
  canOpenWorkerTerminal,
  isMobileH5Viewport,
  requestOpenWorkerTerminal,
} from '../../../../shared/workerTerminalEvents';

type SubmitDomReviewComments = (
  workspaceId: string,
  comments: AgentContextDomReviewComment[],
) => Promise<boolean>;

interface RightDockContextValue {
  store: DockStore;
  chatHost: HTMLDivElement | null;
  setChatHost: (el: HTMLDivElement | null) => void;
  terminalHost: HTMLDivElement | null;
  setTerminalHost: (el: HTMLDivElement | null) => void;
  mcpAppHosts: Readonly<Record<string, HTMLDivElement>>;
  setMcpAppHost: (instanceId: string, el: HTMLDivElement | null) => void;
  workerHosts: Readonly<Record<string, HTMLDivElement>>;
  setWorkerHost: (dispatchId: string, el: HTMLDivElement | null) => void;
  hostView: string | undefined;
  setHostView: (view: string | undefined) => void;
  canvasHosts: Readonly<Record<string, DockCanvasHost>>;
  setCanvasHost: (workspaceId: string, host: DockCanvasHost | null) => void;
  pinUrlReference: (url: string, title?: string) => void;
  registerPinUrlReference: (handler: (url: string, title?: string) => void) => () => void;
  addDomSelectionToChat: (
    workspaceId: string,
    selection: AgentContextDomSelectionRef,
  ) => Promise<ChatDeliveryReceipt>;
  registerAddDomSelectionToChat: (
    handler: (
      workspaceId: string,
      selection: AgentContextDomSelectionRef,
    ) => Promise<ChatDeliveryReceipt>,
  ) => () => void;
  submitDomReviewComments: SubmitDomReviewComments;
  registerSubmitDomReviewComments: (handler: SubmitDomReviewComments) => () => void;
  addTabToChat: (workspaceId: string, tab: AgentContextTabRef) => Promise<ChatDeliveryReceipt>;
  registerAddTabToChat: (
    handler: (workspaceId: string, tab: AgentContextTabRef) => Promise<ChatDeliveryReceipt>,
  ) => () => void;
  startSkillChat: (workspaceId: string, skillName: string) => void;
  registerStartSkillChat: (handler: (workspaceId: string, skillName: string) => void) => () => void;
}

const RightDockContext = createContext<RightDockContextValue | null>(null);

export const RightDockProvider = ({ children }: { children: ReactNode }) => {
  const store = useMemo(
    () =>
      new DockStore(
        typeof window === 'undefined'
          ? undefined
          : createDockSessionPersistence(window.localStorage),
        typeof window === 'undefined'
          ? undefined
          : createDockTabArchivePersistence(window.localStorage),
        typeof window === 'undefined'
          ? undefined
          : createDockTerminalPersistence(window.localStorage),
      ),
    [],
  );
  const [chatHost, setChatHost] = useState<HTMLDivElement | null>(null);
  const [terminalHost, setTerminalHost] = useState<HTMLDivElement | null>(null);
  const [mcpAppHosts, setMcpAppHosts] = useState<Record<string, HTMLDivElement>>({});
  const setMcpAppHost = useCallback((instanceId: string, el: HTMLDivElement | null) => {
    setMcpAppHosts((current) => {
      if (el && current[instanceId] === el) return current;
      if (!el && !current[instanceId]) return current;
      const next = { ...current };
      if (el) next[instanceId] = el;
      else delete next[instanceId];
      return next;
    });
  }, []);
  const [workerHosts, setWorkerHosts] = useState<Record<string, HTMLDivElement>>({});
  const setWorkerHost = useCallback((dispatchId: string, el: HTMLDivElement | null) => {
    setWorkerHosts((current) => {
      if (el && current[dispatchId] === el) return current;
      if (!el && !current[dispatchId]) return current;
      const next = { ...current };
      if (el) next[dispatchId] = el;
      else delete next[dispatchId];
      return next;
    });
  }, []);
  const [hostView, setHostView] = useState<string | undefined>(undefined);
  const [canvasHosts, setCanvasHosts] = useState<Record<string, DockCanvasHost>>({});
  const setCanvasHost = useCallback((workspaceId: string, host: DockCanvasHost | null) => {
    setCanvasHosts((current) => {
      const prev = current[workspaceId];
      if (!host) {
        if (!prev) return current;
        const next = { ...current };
        delete next[workspaceId];
        return next;
      }
      if (
        prev &&
        prev.element === host.element &&
        prev.visible === host.visible &&
        prev.keyboardActive === host.keyboardActive
      )
        return current;
      return { ...current, [workspaceId]: host };
    });
  }, []);
  const pinUrlReferenceRef = useRef<((url: string, title?: string) => void) | null>(null);
  const addDomSelectionToChatRef = useRef<
    | ((
        workspaceId: string,
        selection: AgentContextDomSelectionRef,
      ) => Promise<ChatDeliveryReceipt>)
    | null
  >(null);
  const submitDomReviewCommentsRef = useRef<SubmitDomReviewComments | null>(null);
  const addTabToChatRef = useRef<
    ((workspaceId: string, tab: AgentContextTabRef) => Promise<ChatDeliveryReceipt>) | null
  >(null);
  const startSkillChatRef = useRef<((workspaceId: string, skillName: string) => void) | null>(null);
  const pinUrlReference = useCallback((url: string, title?: string) => {
    pinUrlReferenceRef.current?.(url, title);
  }, []);
  const registerPinUrlReference = useCallback((handler: (url: string, title?: string) => void) => {
    pinUrlReferenceRef.current = handler;
    return () => {
      if (pinUrlReferenceRef.current === handler) pinUrlReferenceRef.current = null;
    };
  }, []);
  const addDomSelectionToChat = useCallback(
    async (workspaceId: string, selection: AgentContextDomSelectionRef) => {
      return (
        (await addDomSelectionToChatRef.current?.(workspaceId, selection)) ?? {
          status: 'unavailable',
          target: null,
        }
      );
    },
    [],
  );
  const registerAddDomSelectionToChat = useCallback(
    (
      handler: (
        workspaceId: string,
        selection: AgentContextDomSelectionRef,
      ) => Promise<ChatDeliveryReceipt>,
    ) => {
      addDomSelectionToChatRef.current = handler;
      return () => {
        if (addDomSelectionToChatRef.current === handler) addDomSelectionToChatRef.current = null;
      };
    },
    [],
  );
  const submitDomReviewComments = useCallback(
    async (workspaceId: string, comments: AgentContextDomReviewComment[]) =>
      (await submitDomReviewCommentsRef.current?.(workspaceId, comments)) ?? false,
    [],
  );
  const registerSubmitDomReviewComments = useCallback((handler: SubmitDomReviewComments) => {
    submitDomReviewCommentsRef.current = handler;
    return () => {
      if (submitDomReviewCommentsRef.current === handler) submitDomReviewCommentsRef.current = null;
    };
  }, []);
  const addTabToChat = useCallback(async (workspaceId: string, tab: AgentContextTabRef) => {
    return (
      (await addTabToChatRef.current?.(workspaceId, tab)) ?? { status: 'unavailable', target: null }
    );
  }, []);
  const registerAddTabToChat = useCallback(
    (handler: (workspaceId: string, tab: AgentContextTabRef) => Promise<ChatDeliveryReceipt>) => {
      addTabToChatRef.current = handler;
      return () => {
        if (addTabToChatRef.current === handler) addTabToChatRef.current = null;
      };
    },
    [],
  );
  const startSkillChat = useCallback((workspaceId: string, skillName: string) => {
    startSkillChatRef.current?.(workspaceId, skillName);
  }, []);
  const registerStartSkillChat = useCallback(
    (handler: (workspaceId: string, skillName: string) => void) => {
      startSkillChatRef.current = handler;
      return () => {
        if (startSkillChatRef.current === handler) startSkillChatRef.current = null;
      };
    },
    [],
  );
  const value = useMemo<RightDockContextValue>(
    () => ({
      store,
      chatHost,
      setChatHost,
      terminalHost,
      setTerminalHost,
      mcpAppHosts,
      setMcpAppHost,
      workerHosts,
      setWorkerHost,
      hostView,
      setHostView,
      canvasHosts,
      setCanvasHost,
      pinUrlReference,
      registerPinUrlReference,
      addDomSelectionToChat,
      registerAddDomSelectionToChat,
      submitDomReviewComments,
      registerSubmitDomReviewComments,
      addTabToChat,
      registerAddTabToChat,
      startSkillChat,
      registerStartSkillChat,
    }),
    [
      store,
      chatHost,
      terminalHost,
      mcpAppHosts,
      setMcpAppHost,
      workerHosts,
      setWorkerHost,
      hostView,
      canvasHosts,
      setCanvasHost,
      pinUrlReference,
      registerPinUrlReference,
      addDomSelectionToChat,
      registerAddDomSelectionToChat,
      submitDomReviewComments,
      registerSubmitDomReviewComments,
      addTabToChat,
      registerAddTabToChat,
      startSkillChat,
      registerStartSkillChat,
    ],
  );
  return (
    <RightDockContext.Provider value={value}>
      <DockPortBridge>{children}</DockPortBridge>
    </RightDockContext.Provider>
  );
};

export const useDockContext = (): RightDockContextValue => {
  const ctx = useContext(RightDockContext);
  if (!ctx) throw new Error('useRightDock must be used within <RightDockProvider>');
  return ctx;
};

/** Dock actions — safe to call from anywhere under the provider. */
export function useRightDock(): DockActions {
  const {
    store,
    pinUrlReference,
    registerPinUrlReference,
    addDomSelectionToChat,
    registerAddDomSelectionToChat,
    submitDomReviewComments,
    registerSubmitDomReviewComments,
    addTabToChat,
    registerAddTabToChat,
    startSkillChat,
    registerStartSkillChat,
  } = useDockContext();
  return useMemo(
    () => ({
      openArtifact: (workspaceId: string, artifactId: string) =>
        store.openArtifact(workspaceId, artifactId),
      openMcpApp: (instanceId: string, title: string) => store.openMcpApp(instanceId, title),
      activateMcpApp: (instanceId: string) => {
        store.activate(mcpAppTabId(instanceId));
      },
      closeMcpApp: (instanceId: string) => store.closeMcpApp(instanceId),
      openWorker: (dispatchId: string, title: string, agentType?: string) =>
        store.openWorker(dispatchId, title, agentType),
      closeWorker: (dispatchId: string) => store.closeWorker(dispatchId),
      openNodeDetail: (workspaceId: string, nodeId: string, title: string, preview?: boolean) =>
        store.openNodeDetail(workspaceId, nodeId, title, preview),
      enterNodePage: (workspaceId: string, nodeId: string) =>
        store.enterNodePage(workspaceId, nodeId),
      openSkill: (scope: CanvasConfigScope, skill: CanvasSkillEntry) =>
        store.openSkill(scope, skill),
      closeSkill: (scope: CanvasConfigScope, skillName: string) =>
        store.close(
          skillTabId(scope.level === 'workspace' ? scope.workspaceId : 'global', skillName),
        ),
      openCanvasPreview: (workspaceId: string, title: string) =>
        store.openCanvasPreview(workspaceId, title),
      openLink: (url: string) => store.openLink(url),
      newLink: () => store.newLink(),
      openChat: () => store.openChat(),
      openScheduledChat: (taskId: string, sessionId?: string) =>
        store.openScheduledChat(taskId, sessionId),
      refreshScheduledChat: (taskId: string) => store.refreshScheduledChat(taskId),
      closeScheduledChat: () => store.closeScheduledChat(),
      toggleChat: () => store.toggleChat(),
      toggleContentTabs: () => store.toggleContentTabs(),
      openTerminal: () => {
        if (isMobileH5Viewport()) {
          if (!canOpenWorkerTerminal()) return;
          const snapshot = store.getSnapshot();
          const wsId = snapshot.activeTerminalWorkspaceId || '__global_chat__';
          const existing = snapshot.terminalTabs[0];
          requestOpenWorkerTerminal({
            dispatchId: existing?.id ?? `dock-term-${wsId}`,
            ptySessionId: existing?.id ?? `dock-term-${wsId}`,
            agentType: 'terminal',
            title: existing?.title ?? 'Terminal',
            cwd: existing?.cwd,
            workspaceId: wsId,
            attachMode: 'spawn',
          });
          return;
        }
        store.openTerminal();
      },
      newTerminal: () => {
        if (isMobileH5Viewport()) {
          if (!canOpenWorkerTerminal()) return;
          const snapshot = store.getSnapshot();
          const wsId = snapshot.activeTerminalWorkspaceId || '__global_chat__';
          const sessionId = `dock-term-${wsId}-${Date.now()}`;
          requestOpenWorkerTerminal({
            dispatchId: sessionId,
            ptySessionId: sessionId,
            agentType: 'terminal',
            title: 'Terminal',
            workspaceId: wsId,
            attachMode: 'spawn',
          });
          return;
        }
        store.newTerminal();
      },
      toggleTerminal: () => {
        if (isMobileH5Viewport()) {
          if (!canOpenWorkerTerminal()) return;
          const snapshot = store.getSnapshot();
          const wsId = snapshot.activeTerminalWorkspaceId || '__global_chat__';
          const existing = snapshot.terminalTabs[0];
          requestOpenWorkerTerminal({
            dispatchId: existing?.id ?? `dock-term-${wsId}`,
            ptySessionId: existing?.id ?? `dock-term-${wsId}`,
            agentType: 'terminal',
            title: existing?.title ?? 'Terminal',
            cwd: existing?.cwd,
            workspaceId: wsId,
            attachMode: 'spawn',
          });
          return;
        }
        store.toggleTerminal();
      },
      closeTerminal: (id?: string) => store.closeTerminal(id),
      setTerminalAgentType: (id: string, agentType?: string, workspaceId?: string) =>
        store.setTerminalAgentType(id, agentType, workspaceId),
      setTerminalCwd: (id: string, cwd: string, workspaceId?: string) =>
        store.setTerminalCwd(id, cwd, workspaceId),
      setMountedWorkspaces: (ids: Iterable<string>) => store.setMountedWorkspaces(ids),
      collapse: () => store.collapse(),
      expand: () => {
        if (!store.activate(store.getSnapshot().activeTabId)) store.openChat();
      },
      isExpanded: () => store.getSnapshot().expanded,
      notifyChatActivity: () => store.notifyChatActivity(),
      pinUrlReference,
      registerPinUrlReference,
      addDomSelectionToChat,
      registerAddDomSelectionToChat,
      submitDomReviewComments,
      registerSubmitDomReviewComments,
      addTabToChat,
      registerAddTabToChat,
      startSkillChat,
      registerStartSkillChat,
    }),
    [
      store,
      pinUrlReference,
      registerPinUrlReference,
      addDomSelectionToChat,
      registerAddDomSelectionToChat,
      submitDomReviewComments,
      registerSubmitDomReviewComments,
      addTabToChat,
      registerAddTabToChat,
      startSkillChat,
      registerStartSkillChat,
    ],
  );
}

export const MobileWorkerTerminal = lazy(() =>
  import('../MobileWorkerTerminal').then((m) => ({ default: m.MobileWorkerTerminal })),
);

const DesktopTerminal = lazy(() =>
  import('../WorkspaceTerminalDock').then((m) => ({ default: m.WorkspaceTerminalDock })),
);

function WorkerTerminal({
  desktop,
  visible,
  ...props
}: import('../../../../shared/dockPort').WorkerTerminalProps) {
  if (!desktop) return <MobileWorkerTerminal {...props} visible={visible} />;
  const { target } = props;
  return (
    <DesktopTerminal
      workspaceId={target.workspaceId || '__global_chat__'}
      externalPtySessionId={target.ptySessionId}
      subscribeWorker={
        target.subscribe ??
        (target.attachMode === 'attach' ? window.canvasWorkspace?.pty?.subscribe : undefined)
      }
      initialCwd={target.cwd}
      terminalTitle={target.title}
      placement="pane"
      open={Boolean(visible)}
      nodes={[]}
      onClose={props.onClose}
    />
  );
}

const DockPortBridge = ({ children }: { children: ReactNode }) => {
  const context = useDockContext();
  const actions = useRightDock();
  const value = useMemo(
    () => ({
      actions,
      workerTerminal: WorkerTerminal,
      stateStore: context.store,
      chatHost: context.chatHost,
      terminalHost: context.terminalHost,
      mcpAppHosts: context.mcpAppHosts,
      workerHosts: context.workerHosts,
      hostView: context.hostView,
      canvasHosts: context.canvasHosts,
    }),
    [
      actions,
      context.store,
      context.chatHost,
      context.terminalHost,
      context.mcpAppHosts,
      context.workerHosts,
      context.hostView,
      context.canvasHosts,
    ],
  );
  return <DockPortProvider value={value}>{children}</DockPortProvider>;
};

export const useRightDockState = (): DockState => {
  const { store } = useDockContext();
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
};

export const useRightDockChatHost = (): HTMLDivElement | null => useDockContext().chatHost;

export const useRightDockTerminalHost = (): HTMLDivElement | null => useDockContext().terminalHost;
