import {
  createContext,
  useContext,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from 'react';
import type { ChatDeliveryReceipt } from './chatTarget';
import type { WorkerTerminalTarget } from './workerTerminalEvents';
import type { DockState } from './dockTypes';
import type {
  AgentContextDomReviewComment,
  AgentContextDomSelectionRef,
  AgentContextTabRef,
  CanvasConfigScope,
  CanvasSkillEntry,
} from '../types';

export interface DockActions {
  openArtifact: (workspaceId: string, artifactId: string) => void;
  openMcpApp: (instanceId: string, title: string) => void;
  activateMcpApp: (instanceId: string) => void;
  closeMcpApp: (instanceId: string) => void;
  openWorker: (dispatchId: string, title: string, agentType?: string) => void;
  closeWorker: (dispatchId: string) => void;
  /** `preview` reuses one browsing tab instead of adding a tab per open. */
  openNodeDetail: (workspaceId: string, nodeId: string, title: string, preview?: boolean) => void;
  enterNodePage: (workspaceId: string, nodeId: string) => void;
  openSkill: (scope: CanvasConfigScope, skill: CanvasSkillEntry) => void;
  closeSkill: (scope: CanvasConfigScope, skillName: string) => void;
  openCanvasPreview: (workspaceId: string, title: string) => boolean;
  openLink: (url: string) => void;
  newLink: () => void;
  openChat: () => void;
  /** Shows a task's conversation in the dock; `sessionId` picks one exact run. */
  openScheduledChat: (taskId: string, sessionId?: string) => void;
  refreshScheduledChat: (taskId: string) => void;
  /** Leaves a task conversation; the chat tab shows the page's own chat. */
  closeScheduledChat: () => void;
  toggleChat: () => void;
  toggleContentTabs: () => void;
  openTerminal: () => void;
  newTerminal: () => void;
  toggleTerminal: () => void;
  closeTerminal: (id?: string) => void;
  setTerminalAgentType: (id: string, agentType?: string, workspaceId?: string) => void;
  setTerminalCwd: (id: string, cwd: string, workspaceId?: string) => void;
  setMountedWorkspaces: (ids: Iterable<string>) => void;
  collapse: () => void;
  /** Show the dock again on the tab it had when it was hidden. */
  expand: () => void;
  /** Read without subscribing, for one-off decisions such as a shortcut. */
  isExpanded: () => boolean;
  notifyChatActivity: () => void;
  pinUrlReference: (url: string, title?: string) => void;
  registerPinUrlReference: (handler: (url: string, title?: string) => void) => () => void;
  addDomSelectionToChat: (workspaceId: string, selection: AgentContextDomSelectionRef) => Promise<ChatDeliveryReceipt>;
  registerAddDomSelectionToChat: (handler: (workspaceId: string, selection: AgentContextDomSelectionRef) => Promise<ChatDeliveryReceipt>) => () => void;
  submitDomReviewComments: (workspaceId: string, comments: AgentContextDomReviewComment[]) => Promise<boolean>;
  registerSubmitDomReviewComments: (handler: (workspaceId: string, comments: AgentContextDomReviewComment[]) => Promise<boolean>) => () => void;
  addTabToChat: (workspaceId: string, tab: AgentContextTabRef) => Promise<ChatDeliveryReceipt>;
  registerAddTabToChat: (handler: (workspaceId: string, tab: AgentContextTabRef) => Promise<ChatDeliveryReceipt>) => () => void;
  startSkillChat: (workspaceId: string, skillName: string) => void;
  registerStartSkillChat: (handler: (workspaceId: string, skillName: string) => void) => () => void;
}

interface DockStateStore {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => DockState;
}

export interface DockCanvasHost {
  element: HTMLDivElement;
  visible: boolean;
  keyboardActive: boolean;
}

export interface WorkerTerminalProps {
  target: WorkerTerminalTarget;
  embedded: true;
  actionsHost: HTMLElement | null;
  onClose: () => void;
  onSessionExit?: (ptySessionId: string, exitCode: number) => void;
  desktop?: boolean;
  visible?: boolean;
}

interface DockPortValue {
  workerTerminal?: ComponentType<WorkerTerminalProps>;
  actions: DockActions;
  stateStore: DockStateStore;
  chatHost: HTMLDivElement | null;
  terminalHost: HTMLDivElement | null;
  mcpAppHosts: Readonly<Record<string, HTMLDivElement>>;
  workerHosts: Readonly<Record<string, HTMLDivElement>>;
  hostView?: string;
  canvasHosts: Readonly<Record<string, DockCanvasHost>>;
}

const DockPortContext = createContext<DockPortValue | null>(null);
const EMPTY_WORKER_HOSTS: Readonly<Record<string, HTMLDivElement>> = {};

export const DockPortProvider = ({ children, value }: { children: ReactNode; value: DockPortValue }) => (
  <DockPortContext.Provider value={value}>{children}</DockPortContext.Provider>
);

const useDockPort = (): DockPortValue => {
  const value = useContext(DockPortContext);
  if (!value) throw new Error('Dock port must be used within RightDockProvider');
  return value;
};

export const useDockWorkerTerminal = () => useContext(DockPortContext)?.workerTerminal;

export const useRightDockWorkerPortal = () => {
  const value = useContext(DockPortContext);
  if (!value) {
    return {
      canOpenInTab: false,
      workerHosts: EMPTY_WORKER_HOSTS,
      openWorker: undefined as DockActions['openWorker'] | undefined,
      closeWorker: undefined as DockActions['closeWorker'] | undefined,
    };
  }
  return {
    canOpenInTab: value.hostView === 'chat',
    workerHosts: value.workerHosts,
    openWorker: value.actions.openWorker,
    closeWorker: value.actions.closeWorker,
  };
};

export const useRightDock = (): DockActions => useDockPort().actions;
export const useRightDockState = (): DockState => {
  const { stateStore } = useDockPort();
  return useSyncExternalStore(stateStore.subscribe, stateStore.getSnapshot);
};
export const useRightDockMcpAppHost = (instanceId: string): HTMLDivElement | null => (
  useDockPort().mcpAppHosts[instanceId] ?? null
);
export const useRightDockCanvasHosts = (): Readonly<Record<string, DockCanvasHost>> => (
  useDockPort().canvasHosts
);
