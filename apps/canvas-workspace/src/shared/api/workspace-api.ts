import type { BrowsingHistoryApi } from '../browsing-history';
import type { MemoryReportApi } from '../memory-report';
import type { ScheduledApi } from '../scheduled';
import type { ArtifactCapabilitiesApi } from '../artifact-capabilities';
import type { AgentRolesApi } from '../agent-roles';
import type { ReferencesApi } from '../references';
import type { PluginMarketApi } from '../plugin-market';
import type {
  CanvasSaveData,
  CanvasSummary,
  KnowledgeTagDefinition,
  WorkspaceNodeListItem,
  WorkspaceNodeRecord,
} from '../canvas';
import type { AgentApi } from './agent-chat';
import type { AgentTeamsApi } from './agent-teams';
import type { AppInfoApi } from './app-info';
import type { ArtifactsApi } from './artifacts';
import type { CanvasModelApi, PromptProfileApi } from './models';
import type {
  CanvasMcpApi,
  CanvasPluginsApi,
  CanvasSkillsApi,
  BuiltInToolsConfigApi,
  SkillsApi,
} from './settings-config';
import type { AgySessionsApi } from './agy-sessions';
import type { ChannelConfigApi } from './channel-config';
import type { CodexSessionsApi } from './codex-sessions';
import type { DefaultBrowserApi } from './default-browser';
import type { DockApi } from './dock';
import type { DialogApi, FileApi } from './files';
import type { ExperimentalApi } from './experimental';
import type { IframeApi } from './iframe';
import type { LinkApi } from './link';
import type { LlmApi } from './llm';
import type { ShellApi } from './shell';
import type { TelemetryApi } from './telemetry';
import type { WebApi } from './web';
import type { RemoteVpsApi } from './remote-vps';

export interface PluginBridge {
  invoke<T = unknown>(
    pluginId: string,
    channel: string,
    ...args: unknown[]
  ): Promise<T>;
}

export type WorkerInputKind = 'followup' | 'approval';

export interface WorkerInputIdentity {
  dispatchId: string;
  sessionId: string;
  startedAt: number;
  mode: 'terminal' | 'structured';
}

export type PtyConnectionState =
  | { status: 'connecting' }
  | { status: 'live'; transport: 'ws' | 'sse' }
  | { status: 'reconnecting'; attempt: number }
  | { status: 'exited'; exitCode: number; reason: 'process' | 'not_found' | 'stopped' }
  | { status: 'error'; message: string; retryable: boolean };

export interface CanvasWorkspaceApi {
  version: string;
  runtimeConfig: {
    perfMode: boolean;
    /** 0 disables the initial-load gate for perf A/B runs. */
    webviewInitialLoadConcurrency: number;
  };
  appInfo: AppInfoApi;
  pluginFlags: Record<string, boolean>;
  pty: {
    workerRuntime?: boolean;
    subscribe?: (
      id: string,
      onData: (data: string) => void,
      onExit: (code: number) => void,
      workspaceId?: string,
    ) => () => void;
    submitWorkerInput?: (
      id: string,
      data: string,
      worker: WorkerInputIdentity,
      kind?: WorkerInputKind,
      workspaceId?: string,
    ) => Promise<'accepted' | 'rejected' | 'unknown'>;
    spawn: (
      id: string,
      cols?: number,
      rows?: number,
      cwd?: string,
      workspaceId?: string,
      env?: Record<string, string | undefined>,
    ) => Promise<{
      ok: boolean;
      pid?: number;
      error?: string;
      reused?: boolean;
      leaseId?: string;
      cols?: number;
      rows?: number;
    }>;
    write: (id: string, data: string) => void;
    resize: (id: string, cols: number, rows: number) => void;
    kill: (id: string, leaseId?: string, workspaceId?: string) => void;
    getCwd: (id: string, workspaceId?: string) => Promise<{ ok: boolean; cwd?: string | null }>;
    /** Hand main the rendered text of a session; it is kept in memory, never saved. */
    publishSnapshot: (id: string, text: string) => void;
    /** Plain-text tail of a session's output held by main. */
    getScrollback: (id: string, maxChars?: number, workspaceId?: string) => Promise<{ ok: boolean; text?: string; error?: string }>;
    checkCommand: (command: string) => Promise<{ ok: boolean; available: boolean; path?: string; error?: string }>;
    onData: (id: string, callback: (data: string) => void) => () => void;
    onExit: (id: string, callback: (exitCode: number) => void) => () => void;
    onState?: (id: string, callback: (state: PtyConnectionState) => void) => () => void;
    onRemoteResize?: (
      id: string,
      callback: (size: { cols: number; rows: number }) => void,
    ) => () => void;
    reconnect?: (id: string) => void;
  };
  store: {
    save: (
      id: string,
      data: unknown,
    ) => Promise<{
      ok: boolean;
      error?: string;
      code?: string;
      revision?: number;
      storageGeneration?: string;
      data?: CanvasSaveData | null;
    }>;
    load: (
      id: string,
    ) => Promise<{ ok: boolean; data?: CanvasSaveData | null; error?: string }>;
    list: () => Promise<{ ok: boolean; ids?: string[]; error?: string }>;
    /** Read-only previews; never migrates, writes, or starts watchers. */
    summaries: (
      ids: string[],
    ) => Promise<{ ok: boolean; summaries?: Record<string, CanvasSummary | null>; error?: string }>;
    delete: (id: string) => Promise<{ ok: boolean; error?: string }>;
    /** Undo a delete: brings a trashed workspace back with its manifest entry. */
    restoreDeleted: (
      id: string,
    ) => Promise<{
      ok: boolean;
      workspace?: { id: string; name: string; rootFolder?: string; folderId?: string };
      error?: string;
    }>;
    getDir: (id: string) => Promise<{ ok: boolean; dir?: string; error?: string }>;
    exportWorkspace: (
      id: string,
      name: string,
    ) => Promise<{
      ok: boolean;
      canceled?: boolean;
      filePath?: string;
      fileCount?: number;
      externalFileCount?: number;
      skippedExternalFileCount?: number;
      error?: string;
    }>;
    importWorkspace: () => Promise<{
      ok: boolean;
      canceled?: boolean;
      workspaceId?: string;
      workspaceName?: string;
      fileCount?: number;
      error?: string;
    }>;
    importWorkspaceFromPath: (filePath: string) => Promise<{
      ok: boolean;
      workspaceId?: string;
      workspaceName?: string;
      fileCount?: number;
      error?: string;
    }>;
    /**
     * Returns workspaces whose canvas.json was clobbered by a v1-unaware
     * writer. Renderer surfaces sticky alerts for each; recovery is via
     * `canvas-cli restore`.
     */
    listPollutedWorkspaces: () => Promise<{
      ok: boolean;
      polluted?: Array<{ workspaceId: string; conflictingNodeIds: string[] }>;
      error?: string;
    }>;
    watchWorkspace: (workspaceId: string) => Promise<{ ok: boolean }>;
    onExternalUpdate: (
      callback: (event: {
        workspaceId: string;
        nodeIds: string[];
        edgeIds?: string[];
        revision?: number;
        kind?: 'create' | 'update' | 'delete';
        source: string;
      }) => void,
    ) => () => void;
    /** Main asks for a final save before it closes storage on quit. */
    onFlushBeforeQuit: (callback: (requestId: string) => void) => () => void;
    /**
     * Answer a flush request once the final save has finished.
     * `ok` is false when a save failed. Omitted means the save finished.
     */
    flushedBeforeQuit: (requestId: string, ok?: boolean) => void;
    /**
     * Read and clear the marker left when the last quit could not finish
     * saving. `pending` is true once, then false.
     */
    consumeUnsavedQuit: () => Promise<{ ok: boolean; pending?: boolean; error?: string }>;
    /**
     * Subscribe to canvas storage migration progress events.
     *
     * `errorKind` distinguishes a critical data-integrity event
     * (`'pollution'`) from a generic migration hiccup.
     */
    onMigrationProgress: (
      callback: (event: {
        workspaceId: string;
        phase:
          | 'starting'
          | 'backup'
          | 'split-nodes'
          | 'commit'
          | 'done'
          | 'error';
        current?: number;
        total?: number;
        message?: string;
        errorKind?: 'pollution' | 'other';
        conflictingNodeIds?: string[];
      }) => void,
    ) => () => void;
  };
  workspaceNodes: {
    list: (workspaceId: string) => Promise<{
      ok: boolean;
      nodes?: WorkspaceNodeListItem[];
      tags?: KnowledgeTagDefinition[];
      error?: string;
    }>;
    read: (workspaceId: string, nodeId: string) => Promise<{
      ok: boolean;
      node?: WorkspaceNodeRecord | null;
      error?: string;
    }>;
    tags: () => Promise<{
      ok: boolean;
      tags?: KnowledgeTagDefinition[];
      error?: string;
    }>;
    upsertTag: (tag: { id?: string; name: string; description?: string }) => Promise<{
      ok: boolean;
      tag?: KnowledgeTagDefinition;
      error?: string;
    }>;
    updateTags: (workspaceId: string, nodeId: string, tags: string[]) => Promise<{
      ok: boolean;
      node?: WorkspaceNodeRecord | null;
      error?: string;
    }>;
    update: (workspaceId: string, nodeId: string, patch: Partial<WorkspaceNodeRecord>) => Promise<{
      ok: boolean;
      node?: WorkspaceNodeRecord | null;
      error?: string;
    }>;
    /** Fires when workspace-node metadata changes in the main process. */
    onChange: (
      callback: (event: { workspaceIds: string[]; source: 'canvas-agent' | 'renderer' }) => void,
    ) => () => void;
  };
  file: FileApi;
  dialog: DialogApi;
  skills: SkillsApi;
  canvasSkills: CanvasSkillsApi;
  canvasMcp: CanvasMcpApi;
  canvasPlugins: CanvasPluginsApi;
  experimental: ExperimentalApi;
  channelConfig: ChannelConfigApi;
  builtInTools: BuiltInToolsConfigApi;
  model: CanvasModelApi;
  memoryReport: MemoryReportApi;
  scheduled: ScheduledApi;
  proactive?: import('../proactive').ProactiveApi;
  artifactCapabilities: ArtifactCapabilitiesApi;
  promptProfile: PromptProfileApi;
  agent: AgentApi;
  agentRoles: AgentRolesApi;
  codexSessions: CodexSessionsApi;
  agySessions: AgySessionsApi;
  agentTeams: AgentTeamsApi;
  iframe: IframeApi;
  llm: LlmApi;
  artifacts: ArtifactsApi;
  references: ReferencesApi;
  shell: ShellApi;
  link: LinkApi;
  defaultBrowser: DefaultBrowserApi;
  web: WebApi;
  dock: DockApi;
  history: BrowsingHistoryApi;
  plugin: PluginBridge;
  pluginMarket: PluginMarketApi;
  telemetry: TelemetryApi;
  remoteVps: RemoteVpsApi;
}
