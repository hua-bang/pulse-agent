import type { ConversationSendInput, ConversationSnapshot } from '../conversation-runtime';
import type {
  AgentChatMessage,
  AgentChatMcpApp,
  AgentChatToolCall,
  AgentClarificationRequest,
  ApprovalCopyKey,
  ApprovalNodeSummary,
  AgentContextDomSelectionRef,
  AgentContextTabRef,
  AgentRequestContext,
  AgentScope,
  AgentScopeRef,
  AgentSessionInfo,
  ChatImageAttachment,
  CrossWorkspaceSessionGroup,
  SessionSearchHit,
} from '../agent-chat';
import type { CanvasNode } from './canvas';

/** Context compaction progress inside a running turn. */
export type AgentCompactionPhase = 'start' | 'end';
import type {
  RoleTurnEndEvent,
  RoleTurnRoleRef,
  RoleTurnStartEvent,
} from '../agent-roles';
import type { AgentObservabilityMarkInput } from '../agent-observability';
import type {
  McpAppEntrypointKind,
  McpAppEntrypointListing,
  McpAppNodeContextApi,
  McpAppEntrypointOpenResult,
  McpAppToolApprovalResponse,
  McpAppToolCallResponse,
} from '../mcp-apps';

export type * from '../agent-chat';

export interface AgentNewSessionResult {
  ok: boolean;
  activeSessionId?: string | null;
  code?: string;
  error?: string;
}

export interface WorkspaceOption {
  id: string;
  name: string;
}

export interface OtherWorkspaceSession extends AgentSessionInfo {
  sourceWorkspaceId: string;
  workspaceName: string;
}

export type ChatRunInputMode = 'steer' | 'follow-up';

export type ToolCallStatus = AgentChatToolCall;

export interface PendingClarification {
  id: string;
  question: string;
  questionKey?: ApprovalCopyKey;
  questionParams?: Record<string, string>;
  context?: string;
  kind?: 'clarification' | 'approval';
  nodePreview?: CanvasNode;
  nodeSummary?: ApprovalNodeSummary;
  defaultAnswer?: string;
  allowSessionApproval?: boolean;
  sessionApprovalScope?: 'node-creation';
}

export interface MentionItem {
  type: 'node' | 'file' | 'folder' | 'workspace' | 'skill' | 'plugin' | 'tag' | 'session' | 'dom' | 'tab' | 'role' | 'app' | 'worker';
  label: string;
  /** For type === 'worker': built-in agent type ('claude-code' | 'codex' | 'agy') and optional active PTY session id. */
  workerAgentType?: string;
  workerPtySessionId?: string;
  workerDispatchId?: string;
  /** For type === 'app': the global MCP App entrypoint. */
  app?: McpAppEntrypointListing;
  /** For type === 'plugin': stable plugin-market listing id. */
  pluginId?: string;
  /** Client-owned brand key; Agent Plugins itself has no portable icon field. */
  pluginIconKey?: string;
  /** For type === 'role': the chat persona's id from the role library. */
  roleId?: string;
  /** For type === 'role': the persona's accent color (popup icon tint). */
  roleColor?: string;
  nodeType?: CanvasNode['type'];
  /** For type === 'node' & nodeType === 'agent': coding agent brand id ('claude-code' | 'codex' | 'pi' | 'agy'). */
  nodeAgentType?: string;
  /** For type === 'node': the canvas node id, used to focus it when clicked. */
  nodeId?: string;
  path?: string;
  workspaceId?: string;
  /** For type === 'tag': workspaces the tag occurs in (global assistant). */
  workspaceIds?: string[];
  /** Extra context shown in the popup row (e.g. skill detail or node workspace). */
  description?: string;
  /** For type === 'session': the referenced chat session id. */
  sessionId?: string;
  /** For type === 'session': index of the first message matching the query. */
  messageIndex?: number;
  /** For type === 'dom': selected iframe/webview DOM element context. */
  domSelection?: AgentContextDomSelectionRef;
  /** For type === 'tab': the referenced right-dock tab. */
  tab?: AgentContextTabRef;
}

/** Progress shown while a multi-role conversation advances through speakers. */
export interface RelayProgress {
  queue: Array<RoleTurnRoleRef | null>;
  /** Index currently speaking; equals `total` once every segment finished. */
  speaking: number;
  total: number;
  /** Set while a graceful stop is pending main-side confirmation. */
  stopping?: boolean;
}

export interface AgentApi {
  mcpApps: McpAppNodeContextApi & {
    /** `kind` lists every entrypoint of that kind instead of one per tool. */
    listEntrypoints: (
      scope: AgentScope,
      kind?: McpAppEntrypointKind,
    ) => Promise<{ ok: boolean; value?: McpAppEntrypointListing[]; error?: string }>;
    openEntrypoint: (
      scope: AgentScope,
      serverName: string,
      toolName: string,
    ) => Promise<McpAppEntrypointOpenResult>;
    listResources: (
      scope: AgentScope,
      serverName: string,
      cursor?: string,
    ) => Promise<{ ok: boolean; value?: unknown; error?: string }>;
    readResource: (
      scope: AgentScope,
      serverName: string,
      uri: string,
    ) => Promise<{ ok: boolean; value?: unknown; error?: string }>;
    callTool: (
      scope: AgentScope,
      serverName: string,
      toolName: string,
      args: unknown,
      approval?: McpAppToolApprovalResponse,
    ) => Promise<McpAppToolCallResponse>;
  };
  prepareChat: (
    scopeRef: AgentScopeRef,
    message: string,
    mentionedWorkspaceIds?: string[],
    requestContext?: AgentRequestContext,
    attachments?: ChatImageAttachment[],
  ) => Promise<{ ok: boolean; sessionId?: string; code?: string; error?: string }>;
  markObservability: (
    input: AgentObservabilityMarkInput,
  ) => Promise<{ ok: boolean; error?: string }>;
  /** Start a prepared turn only after run-scoped listeners are installed. */
  startChat: (sessionId: string) => Promise<{
    ok: boolean;
    modelProvider?: string;
    modelId?: string;
    modelLabel?: string;
    error?: string;
  }>;
  /** Release a prepared turn when its originating surface changes scope. */
  cancelPreparedChat: (sessionId: string) => Promise<{ ok: boolean }>;
  /** Check whether main still owns a prepared run when completion was not observed. */
  getRunStatus: (
    sessionId: string,
    afterSequence?: number,
  ) => Promise<{
    ok: boolean;
    active: boolean;
    replay?: {
      active: boolean;
      cursor: number;
      events: Array<{
        sequence: number;
        channel:
          | 'text-delta'
          | 'chat-complete'
          | 'tool-call'
          | 'tool-result'
          | 'tool-input-start'
          | 'tool-input-delta'
          | 'tool-input-end'
          | 'clarify-request'
          | 'role-turn-start'
          | 'role-turn-end';
        data: unknown;
      }>;
    };
  }>;
  /**
   * Detect whether the conversation `sessionId` has an active run owned by
   * another surface. Runs in the same workspace on a DIFFERENT conversation
   * do not count — that is the parallel-conversations feature.
   */
  getScopeRunStatus: (
    scopeRef: AgentScopeRef,
    sessionId?: string,
  ) => Promise<{
    ok: boolean;
    active: boolean;
    sessionId?: string;
    conversationSessionId?: string;
    pendingClarification?: AgentClarificationRequest;
  }>;
  /** All conversation session ids with an active run in the scope (parallel). */
  getScopeRunningSessions: (
    scopeRef: AgentScopeRef,
  ) => Promise<{ ok: boolean; conversationSessionIds: string[] }>;
  /** @deprecated Compatibility path; new code must use prepareChat/startChat. */
  chat: (
    scopeRef: AgentScopeRef,
    message: string,
    mentionedWorkspaceIds?: string[],
    requestContext?: AgentRequestContext,
    attachments?: ChatImageAttachment[],
  ) => Promise<{ ok: boolean; sessionId?: string; code?: string; error?: string }>;
  /**
   * Conversation-runtime chat (phase-2/4). Drives a conversation by key
   * (scope + sessionId); main owns the per-conversation queue/state and
   * streams the same per-session events the legacy protocol emits.
   */
  conversationChat: (
    scope: AgentScope,
    sessionId: string,
    message: string,
    mentionedWorkspaceIds?: string[],
    requestContext?: AgentRequestContext,
    attachments?: ChatImageAttachment[],
    /** Edit/regenerate: replace history from this user-message index. */
    truncateAt?: number,
    trace?: ConversationSendInput['trace'],
  ) => Promise<{ ok: boolean; sessionId?: string; error?: string }>;
  /**
   * Live state of a running conversation, for a surface that lost its turn
   * stream (renderer reload, another window). Subscribes the calling window to
   * the turn's stream events. Idle or cold conversations report `running: false`.
   */
  conversationAttach: (
    scope: AgentScope,
    sessionId: string,
  ) => Promise<{ ok: boolean; running: boolean; snapshot?: ConversationSnapshot }>;
  /** Abort a conversation's active turn. */
  conversationAbort: (
    scope: AgentScope,
    sessionId: string,
  ) => Promise<{ ok: boolean; error?: string }>;
  /** Graceful relay stop for a conversation's in-flight turn. */
  conversationStopRelay: (
    scope: AgentScope,
    sessionId: string,
  ) => Promise<{ ok: boolean; error?: string }>;
  /** Answer a conversation's pending clarification. */
  conversationClarifyAnswer: (
    scope: AgentScope,
    sessionId: string,
    requestId: string,
    answer: string,
  ) => Promise<{ ok: boolean; error?: string }>;
  onTextDelta: (
    sessionId: string,
    callback: (delta: string) => void,
  ) => () => void;
  onReasoningDelta?: (
    sessionId: string,
    callback: (delta: string) => void,
  ) => () => void;
  onChatComplete: (
    sessionId: string,
    callback: (result: {
      ok: boolean;
      code?: string;
      activeSessionId?: string | null;
      assistantMessages?: AgentChatMessage[];
      response?: string;
      runId?: string;
      error?: string;
      stopped?: boolean;
      speakerRole?: { id: string; name: string; color: string };
    }) => void,
  ) => () => void;
  onConversationUpdated?: (
    sessionId: string,
    callback: (payload: { messages: AgentChatMessage[] }) => void,
  ) => () => void;
  onToolCall: (
    sessionId: string,
    callback: (data: { name: string; args: any; toolCallId?: string }) => void,
  ) => () => void;
  onToolResult: (
    sessionId: string,
    callback: (data: {
      name: string;
      result: string;
      toolCallId?: string;
      status: 'succeeded' | 'failed' | 'cancelled';
      error?: string;
      mcpApp?: AgentChatMcpApp;
    }) => void,
  ) => () => void;
  /** Tool-input streaming: fired when LLM starts emitting tool arguments. */
  onToolInputStart: (
    sessionId: string,
    callback: (data: { id: string; toolName: string }) => void,
  ) => () => void;
  /** Each chunk of raw tool argument JSON. `id` matches `toolCallId` on the final tool-call. */
  onToolInputDelta: (
    sessionId: string,
    callback: (data: { id: string; delta: string }) => void,
  ) => () => void;
  onToolInputEnd: (
    sessionId: string,
    callback: (data: { id: string }) => void,
  ) => () => void;
  /** Context compaction started or ended inside the session's running turn. */
  onCompaction: (
    sessionId: string,
    callback: (data: { phase: AgentCompactionPhase }) => void,
  ) => () => void;
  /**
   * Subscribe to side-channel visual stream chunks emitted by the
   * `visual_render` tool when the upstream LLM/provider does not stream
   * tool-call arguments.
   */
  onVisualStream: (
    callback: (data: {
      workspaceId: string;
      toolCallId: string;
      content: string;
      done?: boolean;
    }) => void,
  ) => () => void;
  onClarifyRequest: (
    sessionId: string,
    callback: (data: AgentClarificationRequest) => void,
  ) => () => void;
  /** Multi-role relay: fired before each segment (single-speaker turns emit one with total=1). */
  onRoleTurnStart: (
    sessionId: string,
    callback: (event: RoleTurnStartEvent) => void,
  ) => () => void;
  /** Fired after each successful segment with its finalized response + speaker snapshot. */
  onRoleTurnEnd: (
    sessionId: string,
    callback: (event: RoleTurnEndEvent) => void,
  ) => () => void;
  /** Graceful relay stop: current segment finishes, queued segments are skipped. */
  stopRelay: (sessionId: string) => Promise<{ ok: boolean; error?: string }>;
  answerClarification: (
    sessionId: string,
    requestId: string,
    answer: string,
  ) => Promise<{ ok: boolean; error?: string }>;
  abort: (sessionId: string) => Promise<{ ok: boolean; error?: string }>;
  getStatus: (
    scopeRef: AgentScopeRef,
  ) => Promise<{ ok: boolean; active: boolean; messageCount: number }>;
  listSkills: (
    scopeRef: AgentScopeRef,
  ) => Promise<{ ok: boolean; skills?: Array<{ name: string; description: string }>; error?: string }>;
  getHistory: (
    scopeRef: AgentScopeRef,
  ) => Promise<{
    ok: boolean;
    messages?: AgentChatMessage[];
    activeSessionId?: string | null;
    totalMessages?: number;
    firstPosition?: number;
    hasMore?: boolean;
  }>;
  listSessions: (
    scopeRef: AgentScopeRef,
  ) => Promise<{ ok: boolean; sessions?: AgentSessionInfo[]; error?: string }>;
  newSession: (
    scopeRef: AgentScopeRef,
  ) => Promise<AgentNewSessionResult>;
  branchSession: (
    scopeRef: AgentScopeRef,
    fromIndex: number,
    sourceSessionId?: string,
  ) => Promise<{
    ok: boolean;
    sourceSessionId?: string;
    activeSessionId?: string | null;
    messages?: AgentChatMessage[];
    code?: string;
    error?: string;
  }>;
  rewindMessages: (
    scopeRef: AgentScopeRef,
    fromIndex: number,
  ) => Promise<{ ok: boolean; error?: string }>;
  loadSession: (
    scopeRef: AgentScopeRef,
    sessionId: string,
  ) => Promise<{
    ok: boolean;
    messages?: AgentChatMessage[];
    activeSessionId?: string | null;
    totalMessages?: number;
    firstPosition?: number;
    hasMore?: boolean;
    code?: string;
    error?: string;
  }>;
  /** Optional paginated fetch for older messages before `beforePosition` (used by remote Web/H5 host). */
  loadEarlierMessages?: (
    scopeRef: AgentScopeRef,
    sessionId: string,
    beforePosition: number,
    limit?: number,
  ) => Promise<{
    ok: boolean;
    messages?: AgentChatMessage[];
    firstPosition?: number;
    hasMore?: boolean;
    error?: string;
  }>;
  renameSession: (
    scopeRef: AgentScopeRef,
    sessionId: string,
    title: string,
  ) => Promise<{ ok: boolean; activeSessionId?: string | null; code?: string; error?: string }>;
  setSessionPinned: (
    scopeRef: AgentScopeRef,
    sessionId: string,
    pinned: boolean,
  ) => Promise<{ ok: boolean; activeSessionId?: string | null; code?: string; error?: string }>;
  deleteSession: (
    scopeRef: AgentScopeRef,
    sessionId: string,
  ) => Promise<{
    ok: boolean;
    activeSessionId?: string | null;
    messages?: AgentChatMessage[];
    code?: string;
    error?: string;
  }>;
  listAllSessions: (
    workspaceNames: Record<string, string>,
  ) => Promise<{ ok: boolean; groups?: CrossWorkspaceSessionGroup[]; error?: string }>;
  /**
   * Keyword search over stored sessions. `title` (default) reads only list
   * metadata, for the @-mention popup; `content` also reads message text,
   * for the sessions rail.
   */
  searchSessions: (
    query: string,
    limit?: number,
    mode?: 'title' | 'content',
  ) => Promise<{ ok: boolean; hits?: SessionSearchHit[]; error?: string }>;
  /** Current session id for a scope (live agent, falling back to disk). */
  getCurrentSession: (
    scopeRef: AgentScopeRef,
  ) => Promise<{ ok: boolean; sessionId?: string | null; error?: string }>;
  /** Fire-and-forget Agent initialization for a likely next turn. */
  warmScope: (scopeRef: AgentScopeRef) => void;
  loadCrossWorkspaceSession: (
    targetWorkspaceId: string,
    sourceWorkspaceId: string,
    sessionId: string,
  ) => Promise<{ ok: boolean; messages?: AgentChatMessage[]; error?: string }>;
  activate: (workspaceId: string) => Promise<{ ok: boolean; error?: string }>;
  deactivate: (workspaceId: string) => Promise<{ ok: boolean; error?: string }>;
  addImageToCanvas: (
    workspaceId: string,
    imagePath: string,
    title?: string,
  ) => Promise<{ ok: boolean; nodeId?: string; error?: string }>;
  polishScheduledPrompt: (payload: {
    title: string;
    currentPrompt?: string;
  }) => Promise<{ ok: boolean; content?: string; error?: string }>;
  streamWorkspaceDoc: (payload: {
    workspaceName: string;
    intent: string;
    currentContent?: string;
  }) => Promise<{ ok: boolean; requestId?: string; error?: string }>;
  onWorkspaceDocDelta: (requestId: string, callback: (delta: string) => void) => () => void;
  onWorkspaceDocComplete: (
    requestId: string,
    callback: (result: { ok: boolean; content?: string; error?: string }) => void,
  ) => () => void;
}
