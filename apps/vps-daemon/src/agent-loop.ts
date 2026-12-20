import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import {
  buildWorkerRoutingPromptGuidance,
  formatWorkerCompletionPrompt,
  sharedStructuredWorkerManager,
  type AgentCapabilityPort,
} from '@pulse-coder/canvas-agent-tools';
import type { PulseStorage, WorkspaceFiles } from '@pulse-coder/storage';
import { Engine, type Context } from 'pulse-coder-engine';
import {
  builtInToolSearchPlugin,
  createMcpPlugin,
  createToolOffloadPlugin,
} from 'pulse-coder-engine/built-in';
import { readJsonBody, resolveRemoteFilePath, sendJson } from './auth.js';
import {
  appendConversationMessages,
  extractStoredMessages,
  replaceConversationMessages,
  type ConversationEdit,
  type StoredChatAttachment,
  type StoredChatMessage,
} from './agent-conversation-store.js';
import {
  buildVpsTurnUserMessage,
  storedMessageToModelMessage,
  type VpsResolvedAttachment,
  type VpsTurnRequestContext,
} from './agent-turn-context.js';
import type { WorkspaceDirRegistry } from './agent-workdir.js';
import { DesktopRuns } from './desktop-runs.js';
import { AgentRunHub, type AgentRunContext } from './agent-runs.js';
import {
  loadPersistedAgentRuns,
  persistAgentRun,
  removePersistedAgentRun,
  type DurableAgentRunRecord,
} from './agent-run-persistence.js';
import { summarizeCanvasForPrompt } from './agent-canvas-tools.js';
import { createReplyImageTool } from './agent-reply-image.js';
import { createVpsEngineTools } from './agent-engine-tools.js';
import {
  buildVpsLlmProvider,
  resolveAgentLlmConfig,
  saveAgentLlmConfigToEnvFile,
  type AgentLlmOverride,
} from './agent-llm.js';
import {
  buildVpsMemoryPromptSection,
  buildVpsPromptProfileSection,
  forgetVpsMemory,
  listVpsMemory,
  readVpsPromptProfile,
  resetVpsPromptProfile,
  saveVpsMemory,
  saveVpsPromptProfile,
  type VpsMemoryKind,
  type VpsMemoryScope,
  type VpsPromptProfile,
} from './agent-memory.js';
import { createVpsInboxController } from './agent-inbox.js';
import { createVpsScheduledController } from './agent-scheduled.js';
import { listVpsSkills } from './agent-skills.js';
import { createVpsTriggerController } from './agent-triggers.js';
import { resolveVpsMcpConfigPaths } from './agent-web-tools.js';
import type { CapabilityRelay } from './capability-relay.js';
import { MAX_CONTENT_BLOCKS, MAX_TOOL_PREVIEWS, sanitizeContentBlocks, sanitizeToolPreviews, type ChatRoomHub } from './chat-room.js';
import {
  DelegationSessionMap,
  runRemoteDelegation,
  sanitizeFederatedWorkspaces,
  type DelegationRequest,
  type DelegationResult,
  type FederatedWorkspaceRef,
} from './agent-delegate.js';
import { formatNodesTopologyForPrompt, probeNodesTopology, readNodeRegistry } from './nodes-registry.js';
import {
  canUseGlobalChat,
  canUseRuntime,
  canWriteWorkspace,
  GLOBAL_CHAT_SCOPE_ID,
  isSafeWorkspaceId,
  resolvePrincipalName,
  resolveStorageScopeId,
  scopeClientId,
  type ShareTokenRecord,
  type AuthPrincipal,
} from './shares.js';

const MAX_HISTORY_MESSAGES = 48;
const MAX_TOOL_OUTPUT_CHARS = 16_000;

export interface VpsAgentController {
  handleRequest: (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    principal: AuthPrincipal,
  ) => Promise<boolean>;
  close: () => void;
}

function serializeToolOutput(value: unknown): string {
  const raw = typeof value === 'string' ? value : JSON.stringify(value);
  if (raw.length <= MAX_TOOL_OUTPUT_CHARS) return raw;
  return `${raw.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n... [truncated ${raw.length - MAX_TOOL_OUTPUT_CHARS} chars]`;
}

export function createVpsAgentController(options: {
  storage: PulseStorage;
  files: WorkspaceFiles;
  dataDir: string;
  workDir: string;
  /** Each workspace's run folder, shared with the terminal hub. */
  workspaceDirs: WorkspaceDirRegistry;
  /** Persistent PTY hub for async worker dispatch and terminal tools. */
  ptyHub?: import('./pty-hub.js').PtyHub;
  chatRoomHub: ChatRoomHub;
  /** Optional desktop capability relay for invoking connected Mac browser/dock capabilities. */
  capabilityRelay?: CapabilityRelay;
  authenticateToken?: (token: string) => AuthPrincipal | null;
  onMutation?: () => void;
}): VpsAgentController {
  const {
    storage,
    files,
    dataDir,
    workDir,
    workspaceDirs,
    ptyHub,
    chatRoomHub,
    capabilityRelay,
    authenticateToken,
    onMutation,
  } = options;
  const relayCapabilityPort: AgentCapabilityPort | undefined = capabilityRelay
    ? {
        call: async (name, input, callCtx) => {
          const res = await capabilityRelay.callCapability({
            workspaceId: callCtx.workspaceId,
            name,
            input,
          });
          if (res.ok) return { ok: true, value: res.value };
          const rawCode = res.error?.code || 'capability_unavailable';
          const code = rawCode === 'runtime_unreachable' ? 'capability_unavailable' : rawCode;
          return {
            ok: false,
            error: {
              code,
              message:
                res.error?.message ||
                `Capability "${name}" requires a connected Desktop client for workspace "${callCtx.workspaceId}".`,
              ...(res.error?.details !== undefined ? { details: res.error.details } : {}),
            },
          };
        },
      }
    : undefined;
  const desktop = new DesktopRuns(chatRoomHub);
  const runs = new AgentRunHub({
    externalLeaseDelay: (workspaceId, sessionId, initial) => chatRoomHub.externalLeaseDelay(workspaceId, sessionId, initial),
    onFinish: (info) => { void removePersistedAgentRun(storage, info).catch(() => undefined); },
    onSessionChange: (workspaceId, sessionId, active, queued) => {
      chatRoomHub.setRun(workspaceId, sessionId, active, queued);
    },
  });
  const delegations = new DelegationSessionMap();
  const inbox = createVpsInboxController({
    dataDir,
    onExecuteAction: async (item, action) => {
      const llmConfig = resolveAgentLlmConfig();
      if (!llmConfig) return { ok: false, error: 'No LLM model configured.' };
      const targetWs = item.workspaceId || GLOBAL_CHAT_SCOPE_ID;
      const isGlobal = targetWs === GLOBAL_CHAT_SCOPE_ID;
      const targetDir = isGlobal
        ? workDir
        : await workspaceDirs.resolve(targetWs, undefined, { kind: 'admin' }).catch(() => workDir);
      const sessionId = item.sessionId || `inbox-${item.id}`;
      const runId = `run-${randomUUID().slice(0, 12)}`;
      return new Promise<{ ok: boolean; note?: string; error?: string }>((resolve) => {
        const submitted = runs.submit(
          {
            runId,
            workspaceId: targetWs,
            sessionId,
            clientId: 'admin:inbox-action',
            senderName: '收件箱确认',
            prompt: action.prompt,
          },
          async (runCtx) => {
            try {
              const res = await executeRun(runCtx, llmConfig, targetDir, {
                principal: { kind: 'admin' },
                isGlobalScope: isGlobal,
                triggerDepth: 1,
              });
              const ok = res.ok === true;
              const responseText = typeof res.response === 'string' ? res.response.trim() : '';
              resolve({
                ok,
                ...(responseText ? { note: responseText.slice(0, 220) } : {}),
                ...(typeof res.error === 'string' && res.error ? { error: res.error } : {}),
              });
              return res;
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              resolve({ ok: false, error: message });
              return { ok: false, stopped: false, response: '', error: message };
            }
          },
          (error) => resolve({ ok: false, error }),
        );
        if ('error' in submitted) {
          resolve({ ok: false, error: submitted.error });
        }
      });
    },
  });

  const scheduled = createVpsScheduledController({
    dataDir,
    executeTask: async (task) => {
      const llmConfig = resolveAgentLlmConfig();
      if (!llmConfig) return { ok: false, error: 'No LLM model configured for scheduled run.' };
      const sessionId = `sched-${task.id}`;
      const runId = `run-${randomUUID().slice(0, 12)}`;
      return new Promise<{ ok: boolean; sessionId?: string; error?: string }>((resolve) => {
        const submitted = runs.submit(
          {
            runId,
            workspaceId: GLOBAL_CHAT_SCOPE_ID,
            sessionId,
            clientId: 'admin:scheduler',
            senderName: '定时任务',
            prompt: task.prompt,
          },
          async (runCtx) => {
            try {
              const res = await executeRun(runCtx, llmConfig, workDir, {
                titlePrefix: `[定时] ${task.title}: `,
                principal: { kind: 'admin' },
                isGlobalScope: true,
                triggerDepth: 1,
              });
              const ok = res.ok === true;
              const error = typeof res.error === 'string' ? res.error : undefined;
              const summary = typeof res.response === 'string' && res.response.trim()
                ? res.response.trim().slice(0, 600)
                : (error || '定时任务执行完成');
              await inbox.addItem({
                bucket: ok ? 'handled' : 'needs-you',
                source: 'scheduled',
                sourceLabel: '定时任务',
                workspaceId: GLOBAL_CHAT_SCOPE_ID,
                sessionId,
                triggerId: task.id,
                title: task.title,
                summary,
                ...(ok ? { resolvedNote: '定时任务已自动完成' } : {}),
              }).catch(() => undefined);
              resolve({ ok, sessionId, ...(error ? { error } : {}) });
              return res;
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              resolve({ ok: false, sessionId, error: message });
              return { ok: false, stopped: false, response: '', error: message };
            }
          },
          (error) => resolve({ ok: false, sessionId, error }),
        );
        if ('error' in submitted) {
          resolve({ ok: false, sessionId, error: submitted.error });
        }
      });
    },
  });

  const triggers = createVpsTriggerController({
    dataDir,
    defaultCwd: workDir,
    isSessionBusy: (workspaceId, sessionId) =>
      Boolean(
        runs.activeRun(workspaceId, sessionId) ||
        runs.queued(workspaceId, sessionId).length > 0 ||
        chatRoomHub.isBusy(workspaceId, sessionId),
      ),
    onQuietSkip: async (trigger, detail) => {
      await inbox.recordQuietSkip({
        triggerId: trigger.id,
        title: trigger.title,
        detail,
      });
    },
    executeTrigger: async (trigger, probeResult) => {
      const llmConfig = resolveAgentLlmConfig();
      if (!llmConfig) return { ok: false, error: 'No LLM model configured for trigger run.' };
      const targetWs = trigger.workspaceId || GLOBAL_CHAT_SCOPE_ID;
      const isGlobal = targetWs === GLOBAL_CHAT_SCOPE_ID;
      const targetDir = isGlobal
        ? workDir
        : await workspaceDirs.resolve(targetWs, undefined, { kind: 'admin' }).catch(() => workDir);
      const sessionId = trigger.sessionId || `trg-${trigger.id}`;
      const runId = `run-${randomUUID().slice(0, 12)}`;
      const tag = trigger.kind === 'followup' ? 'Follow-up Event' : 'Heartbeat Event';
      const promptLines = [
        `[${tag}] "${trigger.title}" triggered (${probeResult.detail}).`,
        ...(probeResult.excerpt ? ['', 'Probe output excerpt:', probeResult.excerpt] : []),
        '',
        'Instructions:',
        trigger.prompt,
        '',
        'If this requires the user to approve or make a decision, call `inbox_add_item` with bucket="needs-you" and concise one-click actions; otherwise summarize factually and concisely.',
      ].join('\n');

      return new Promise<{ ok: boolean; sessionId?: string; error?: string }>((resolve) => {
        const submitted = runs.submit(
          {
            runId,
            workspaceId: targetWs,
            sessionId,
            clientId: `admin:trigger:${trigger.kind}`,
            senderName: trigger.kind === 'followup' ? '自动回访' : 'Heartbeat 巡检',
            prompt: promptLines,
          },
          async (runCtx) => {
            const beforeCount = (await inbox.getSnapshot()).items.length;
            try {
              const res = await executeRun(runCtx, llmConfig, targetDir, {
                titlePrefix: `[${trigger.kind === 'followup' ? '回访' : '巡检'}] ${trigger.title}: `,
                principal: { kind: 'admin' },
                isGlobalScope: isGlobal,
                triggerDepth: trigger.triggerDepth + 1,
              });
              const ok = res.ok === true;
              const error = typeof res.error === 'string' ? res.error : undefined;
              const afterCount = (await inbox.getSnapshot()).items.length;
              if (afterCount === beforeCount) {
                const summary = typeof res.response === 'string' && res.response.trim()
                  ? res.response.trim().slice(0, 600)
                  : (error || probeResult.detail);
                await inbox.addItem({
                  bucket: ok ? 'handled' : 'needs-you',
                  source: trigger.kind,
                  sourceLabel: trigger.kind === 'followup' ? '自注册回访' : 'Heartbeat 巡检',
                  workspaceId: targetWs,
                  sessionId,
                  triggerId: trigger.id,
                  title: trigger.title,
                  summary,
                  ...(ok ? { resolvedNote: '后台自动验收完成' } : {}),
                }).catch(() => undefined);
              }
              resolve({ ok, sessionId, ...(error ? { error } : {}) });
              return res;
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              resolve({ ok: false, sessionId, error: message });
              return { ok: false, stopped: false, response: '', error: message };
            }
          },
          (error) => resolve({ ok: false, sessionId, error }),
        );
        if ('error' in submitted) {
          resolve({ ok: false, sessionId, error: submitted.error });
        }
      });
    },
  });
  chatRoomHub.onExternalRelease = (workspaceId, sessionId) => {
    desktop.release(workspaceId, sessionId);
    runs.dispatch(workspaceId, sessionId);
  };
  chatRoomHub.cancelRun = (workspaceId, runId) => (
    runs.get(runId)?.workspaceId === workspaceId && runs.abort(runId)
  );
  chatRoomHub.onUserTurnActivity = (workspaceId, conversationId) => {
    void triggers.cancelSessionFollowups(workspaceId, conversationId).catch(() => undefined);
  };

  const tokenWorkspace = (principal: AuthPrincipal) => (
    principal.kind === 'share' ? principal.share.workspaceId : ''
  );

  const warmEngines = new Map<string, { sig: string; enginePromise: Promise<Engine> }>();

  function getWarmEngine(mcpConfigPaths: string[]): Promise<Engine> {
    const key = mcpConfigPaths.join('|');
    const sig = mcpConfigPaths
      .map((p) => {
        try {
          return `${p}:${statSync(p).mtimeMs}`;
        } catch {
          return `${p}:missing`;
        }
      })
      .join('|');
    const existing = warmEngines.get(key);
    if (existing && existing.sig === sig) {
      return existing.enginePromise;
    }
    if (existing) {
      void existing.enginePromise.then((old) => old.dispose()).catch(() => undefined);
    }
    const engine = new Engine({
      disableBuiltInPlugins: true,
      builtInTools: {},
      enginePlugins: {
        plugins: [
          builtInToolSearchPlugin,
          ...(mcpConfigPaths.length > 0 ? [createMcpPlugin({ configPaths: mcpConfigPaths })] : []),
          createToolOffloadPlugin({ dir: join(dataDir, 'offload') }),
        ],
        scan: false,
      },
    });
    const enginePromise = engine.initialize().then(() => engine).catch((err) => {
      if (warmEngines.get(key)?.enginePromise === enginePromise) {
        warmEngines.delete(key);
      }
      void engine.dispose().catch(() => undefined);
      throw err;
    });
    warmEngines.set(key, { sig, enginePromise });
    return enginePromise;
  }

  interface ExecuteRunInput {
    interactiveWorkers?: boolean;
    requestContext?: VpsTurnRequestContext;
    mentionedWorkspaceIds?: string[];
    attachments?: StoredChatAttachment[];
    edit?: ConversationEdit;
    titlePrefix?: string;
    principal?: AuthPrincipal;
    isGlobalScope?: boolean;
    federatedWorkspaces?: FederatedWorkspaceRef[];
    triggerDepth?: number;
  }

  function resolveAttachmentsForModel(
    workspaceId: string,
    attachments: StoredChatAttachment[] | undefined,
  ): VpsResolvedAttachment[] {
    if (!Array.isArray(attachments) || attachments.length === 0) return [];
    const out: VpsResolvedAttachment[] = [];
    for (const att of attachments.slice(0, 8)) {
      if (!att || typeof att.path !== 'string' || !att.path.trim()) continue;
      const uri = att.path.trim();
      if (uri.startsWith('pulse-remote://')) {
        const rel = uri.slice('pulse-remote://'.length).replace(/^\/+/, '');
        if (!rel.startsWith(`${workspaceId}/`)) continue;
        const resolved = resolveRemoteFilePath(dataDir, uri);
        if (resolved) {
          out.push({
            localPath: resolved,
            ...(att.fileName ? { fileName: att.fileName } : {}),
            ...(att.mimeType ? { mimeType: att.mimeType } : {}),
          });
        }
      }
    }
    return out;
  }

  async function executeRun(
    ctx: AgentRunContext,
    llmConfig: NonNullable<ReturnType<typeof resolveAgentLlmConfig>>,
    runDir: string,
    turnInput: ExecuteRunInput = {},
  ): Promise<Record<string, unknown>> {
    const { workspaceId, sessionId, runId, prompt: userText, senderName, clientId } = ctx.info;
    ctx.emit('session', { sessionId, runId, provider: llmConfig.provider, model: llmConfig.model });

    const storedAttachments = Array.isArray(turnInput.attachments) && turnInput.attachments.length > 0
      ? turnInput.attachments
      : undefined;
    const baseTitle = userText || storedAttachments?.[0]?.fileName || 'Image attachment';
    const titleHint = turnInput.titlePrefix ? `${turnInput.titlePrefix}${baseTitle}` : baseTitle;
    const userMessage: StoredChatMessage = {
      role: 'user',
      content: userText,
      timestamp: Date.now(),
      runId,
      senderName,
      ...(storedAttachments ? { attachments: storedAttachments } : {}),
      ...(turnInput.requestContext?.contextSnapshot ? { contextSnapshot: turnInput.requestContext.contextSnapshot } : {}),
    };
    // The user turn is durable before the model runs, so peers that reload
    // mid-run see it and a daemon crash cannot lose it.
    let storedHistory: StoredChatMessage[];
    if (turnInput.edit) {
      try {
        storedHistory = await replaceConversationMessages(storage, workspaceId, sessionId, turnInput.edit, userMessage, titleHint);
      } catch (err) {
        return { ok: false, code: 'CHAT_RECOVERY_REJECTED', error: err instanceof Error ? err.message : String(err) };
      }
    } else {
      storedHistory = extractStoredMessages(await storage.conversations.read(workspaceId, sessionId));
      const alreadyDurable = storedHistory.at(-1)?.role === 'user' && storedHistory.at(-1)?.runId === runId;
      if (!alreadyDurable) await appendConversationMessages(storage, workspaceId, sessionId, [userMessage], titleHint);
    }
    onMutation?.();

    const isGlobalScope = turnInput.isGlobalScope ?? (workspaceId === GLOBAL_CHAT_SCOPE_ID);
    const logicalWorkspaceId = isGlobalScope ? GLOBAL_CHAT_SCOPE_ID : workspaceId;
    const isAdmin = !turnInput.principal || turnInput.principal.kind === 'admin';
    const canEditMemory =
      isAdmin || (turnInput.principal?.kind === 'share' && turnInput.principal.share.role !== 'viewer');
    const allowedWorkspaceId = turnInput.principal?.kind === 'share' ? turnInput.principal.share.workspaceId : undefined;
    const imageWorkspaceId = allowedWorkspaceId ?? logicalWorkspaceId;
    const replyImageTool = isSafeWorkspaceId(imageWorkspaceId)
      && (!turnInput.principal || canWriteWorkspace(turnInput.principal))
      ? createReplyImageTool({ files, dataDir, workspaceId: imageWorkspaceId, workDir: runDir, isAdmin })
      : undefined;
    const federatedWorkspaces = isGlobalScope ? (turnInput.federatedWorkspaces ?? []) : [];
    const [skills, canvasSummary, remoteNodes, memorySection, promptProfileSection] = await Promise.all([
      listVpsSkills(runDir, isAdmin, dataDir),
      summarizeCanvasForPrompt(storage, logicalWorkspaceId, allowedWorkspaceId, federatedWorkspaces),
      isGlobalScope && !allowedWorkspaceId ? probeNodesTopology(dataDir) : Promise.resolve([]),
      buildVpsMemoryPromptSection(dataDir, logicalWorkspaceId, isAdmin),
      buildVpsPromptProfileSection(dataDir, isAdmin),
    ]);
    const nodesSection = formatNodesTopologyForPrompt(remoteNodes);
    const skillsSection =
      skills.length > 0
        ? `Available skills (call load_skill(name) before applying one):\n${skills
            .map((s) => `- ${s.name}: ${s.description}`)
            .join('\n')}`
        : 'No custom skills installed in .pulse-coder/skills.';
    const systemPrompt = [
      'You are Pulse Canvas Super Agent running 24/7 on the host workspace node.',
      `Workspace ID: ${logicalWorkspaceId}`,
      `Working directory: ${runDir}`,
      ...(replyImageTool ? ['When replying with an image file or a screenshot saved on this host, call reply_with_image to display it inline.'] : []),
      ...(capabilityRelay?.hasConnectedClient(logicalWorkspaceId)
        ? ['A Pulse Canvas Desktop app is connected on this host: use deferred built-in browser tools (`dock_open_tab`, `dock_list_tabs`, `dock_activate_tab`, `browser_read_page`, `page_click`, `page_fill`, `page_press`, `page_scroll`, `page_wait_for`) to open and interact with webpages in its embedded RightDock browser.']
        : []),
      ...(memorySection ? [memorySection] : []),
      skillsSection,
      isGlobalScope
        ? 'You are the Global Personal Assistant & Router Agent. Use fast-path canvas_* tools directly for simple lookups or quick notes. For multi-step workspace work (running tests, editing code, deep investigations), call delegate_to_workspace to dispatch a Worker Agent session (which reuses the same session on follow-ups). By default (wait=false), delegation dispatches asynchronously in the background without blocking so you can reply immediately and the user can open the worker session anytime; pass wait=true only when the user explicitly needs the worker result synthesized right here.'
        : 'Use environment tools (bash, read, write, edit, ls, grep) to inspect or run code in the workspace, and canvas_* tools to read or organize the Pulse Canvas.',
      [
        '## Proactive Super Agent Discipline',
        '- Investigate before asking: inspect available context (workspaces, canvas nodes, memory, git/files) with read-only tools first, choose the safest reasonable default, and execute end-to-end.',
        '- Only call `clarify` when truly blocked after checking context: destructive/irreversible actions, missing secrets/credentials, or genuine ambiguity that materially changes the outcome.',
        '- Recover from tool errors by diagnosing the root cause and trying an alternative path before reporting a blocker.',
        '- Verify your changes before reporting completion, and surface any important risks or 1-2 high-value next steps concisely.',
        ...(isAdmin
          ? [
              '- For asynchronous waits (e.g. after opening a PR, starting a build, or waiting on a check), call `trigger_create_followup` only when ending the current turn to wait asynchronously—do not schedule a follow-up if you will keep polling in the same turn, and at most one pending follow-up is kept per session (a newer one replaces the older one).',
              '- For recurring intranet/status monitoring, prefer `trigger_create_heartbeat` with a zero-token HTTP or read-only command probe so normal checks stay silent.',
            ]
          : []),
      ].join('\n'),
      'Per-message canvas summary, remote node topology, selection, mentions, or quick actions may appear inside a `<turn_context>` block at the start of the latest user message.',
      'Be concise, direct, and reply in the user’s language.',
      ...(promptProfileSection ? [promptProfileSection] : []),
    ].join('\n\n');
    const resolvedAttachments = resolveAttachmentsForModel(allowedWorkspaceId ?? workspaceId, storedAttachments);
    const modelUserContent = buildVpsTurnUserMessage(
      userText,
      turnInput.requestContext,
      turnInput.mentionedWorkspaceIds,
      resolvedAttachments,
      [canvasSummary, nodesSection],
    );
    const context: Context = {
      messages: [
        ...storedHistory.slice(-MAX_HISTORY_MESSAGES).map(storedMessageToModelMessage),
        { role: 'user', content: modelUserContent },
      ],
    };

    let fullAssistantText = '';
    const toolStartedById = new Map<string, number>();
    const toolFinishedById = new Map<string, number>();
    let toolSeq = 0;
    let lastRoomPushAt = 0;
    // Peers not attached to the run stream still read the room preview; keep it complete.
    const mirrorRoom = (toolName?: string, force = false) => {
      const now = Date.now();
      if (!force && now - lastRoomPushAt < 180) return;
      lastRoomPushAt = now;
      const snapshot = runs.snapshot(runId);
      if (!snapshot) return;
      const offset = Math.max(0, snapshot.tools.length - MAX_TOOL_PREVIEWS);
      const tools = sanitizeToolPreviews(snapshot.tools.slice(offset).map((tool, index) => ({
        id: offset + index + 1,
        toolCallId: tool.toolCallId,
        name: tool.name,
        status: tool.status,
        args: tool.args,
        result: tool.name === 'worker_dispatch' || tool.name === 'delegate_to_workspace' ? tool.result : undefined,
        startedAt: toolStartedById.get(tool.toolCallId),
        finishedAt: toolFinishedById.get(tool.toolCallId),
      })));
      chatRoomHub.updateStream(workspaceId, sessionId, {
        runId,
        clientId,
        senderName,
        prompt: userText,
        text: snapshot.text,
        contentBlocks: sanitizeContentBlocks(snapshot.contentBlocks.slice(-MAX_CONTENT_BLOCKS)),
        toolName,
        ...(tools ? { tools } : {}),
      });
    };

    const persistReply = async (turnStatus?: 'stopped' | 'failed', errorMessage?: string) => {
      const snapshot = runs.snapshot(runId);
      if (!snapshot) return;
      const toolCalls = snapshot.tools.map((tool, index) => {
        const { inputStreaming: _inputStreaming, ...details } = tool;
        const call = { ...details, id: index + 1, args: tool.args ?? {} };
        if (tool.status !== 'running') return { ...call, status: tool.status };
        return {
          ...call,
          status: turnStatus === 'failed' ? 'failed' as const : 'cancelled' as const,
          ...(turnStatus === 'failed' && errorMessage ? { error: errorMessage.slice(0, 1000) } : {}),
        };
      });
      if (!fullAssistantText && toolCalls.length === 0 && !turnStatus) return;
      await appendConversationMessages(storage, workspaceId, sessionId, [{
        role: 'assistant',
        content: snapshot.text,
        contentBlocks: snapshot.contentBlocks,
        timestamp: Date.now(),
        runId,
        ...(turnStatus ? { turnStatus } : {}),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
      }], titleHint);
      onMutation?.();
    };

    const federatedById = new Map(federatedWorkspaces.map((f) => [f.workspaceId, f]));
    const delegateTask = isGlobalScope
      ? async (req: DelegationRequest): Promise<DelegationResult> => {
          const targetWs = req.workspaceId?.trim() || '';
          const nodeId = req.nodeId?.trim() || 'local';
          const wait = req.wait === true;
          if (!targetWs || targetWs === GLOBAL_CHAT_SCOPE_ID || !isSafeWorkspaceId(targetWs)) {
            return { ok: false, nodeId, workspaceId: targetWs, sessionId: '', reused: false, error: 'Invalid target workspaceId.' };
          }
          const fed = federatedById.get(targetWs);
          const isFedLocal = Boolean(fed?.localAuthorized);
          const { sessionId: workerSessionId, reused } = delegations.resolve(
            sessionId,
            fed && !isFedLocal ? 'federated' : nodeId,
            targetWs,
            req.sessionId,
          );
          if (
            fed &&
            !isFedLocal &&
            ((allowedWorkspaceId && targetWs !== allowedWorkspaceId) ||
              nodeId === 'federated' ||
              !(await storage.canvas.read(targetWs).catch(() => null)))
          ) {
            return runRemoteDelegation(
              {
                id: 'federated',
                name: fed.workspaceName || fed.workspaceId,
                role: 'worker',
                endpoint: fed.endpoint,
                token: fed.token,
                createdAt: '',
              },
              { workspaceId: targetWs, sessionId: workerSessionId, task: req.task, reused, wait, signal: ctx.signal },
            );
          }
          if (allowedWorkspaceId && nodeId !== 'local') {
            return { ok: false, nodeId, workspaceId: targetWs, sessionId: '', reused: false, error: 'Remote VPS delegation requires admin access.' };
          }
          if (allowedWorkspaceId && targetWs !== allowedWorkspaceId && !isFedLocal) {
            return { ok: false, nodeId, workspaceId: targetWs, sessionId: '', reused: false, error: `Access denied: this token is scoped to workspace "${allowedWorkspaceId}".` };
          }
          if (nodeId !== 'local') {
            const node = readNodeRegistry(dataDir).find((n) => n.id === nodeId);
            if (!node) {
              return { ok: false, nodeId, workspaceId: targetWs, sessionId: workerSessionId, reused, error: `Unknown VPS node: ${nodeId}` };
            }
            return runRemoteDelegation(node, { workspaceId: targetWs, sessionId: workerSessionId, task: req.task, reused, wait, signal: ctx.signal });
          }
          const targetRunDir = await workspaceDirs.resolve(targetWs, undefined, turnInput.principal ?? { kind: 'admin' });
          const workerRunId = `run-${randomUUID().slice(0, 12)}`;
          if (!wait) {
            const submitted = runs.submit(
              {
                runId: workerRunId,
                workspaceId: targetWs,
                sessionId: workerSessionId,
                clientId,
                senderName: '全局派发',
                prompt: req.task,
              },
              (workerCtx) => executeRun(workerCtx, llmConfig, targetRunDir, {
                titlePrefix: '[全局派发] ',
                principal: turnInput.principal,
                isGlobalScope: false,
              }),
            );
            if ('error' in submitted) {
              return { ok: false, nodeId: 'local', workspaceId: targetWs, sessionId: workerSessionId, reused, error: submitted.error };
            }
            return {
              ok: true,
              dispatched: true,
              nodeId: 'local',
              workspaceId: targetWs,
              sessionId: workerSessionId,
              reused,
              summary: `Dispatched asynchronously to worker session ${workerSessionId}.`,
            };
          }
          return new Promise<DelegationResult>((resolve) => {
            const onAbort = () => {
              runs.abort(workerRunId);
            };
            ctx.signal.addEventListener('abort', onAbort, { once: true });
            const submitted = runs.submit(
              {
                runId: workerRunId,
                workspaceId: targetWs,
                sessionId: workerSessionId,
                clientId,
                senderName: '全局派发',
                prompt: req.task,
              },
              async (workerCtx) => {
                try {
                  const res = await executeRun(workerCtx, llmConfig, targetRunDir, {
                    titlePrefix: '[全局派发] ',
                    principal: turnInput.principal,
                    isGlobalScope: false,
                  });
                  ctx.signal.removeEventListener('abort', onAbort);
                  const replyText =
                    typeof res.response === 'string' && res.response.trim()
                      ? res.response.trim()
                      : typeof res.text === 'string' && res.text.trim()
                        ? res.text.trim()
                        : '(Worker completed without text output)';
                  resolve({
                    ok: res.ok !== false,
                    nodeId: 'local',
                    workspaceId: targetWs,
                    sessionId: workerSessionId,
                    reused,
                    summary: replyText,
                    ...(typeof res.error === 'string' && res.error ? { error: res.error } : {}),
                  });
                  return res;
                } catch (err) {
                  ctx.signal.removeEventListener('abort', onAbort);
                  resolve({
                    ok: false,
                    nodeId: 'local',
                    workspaceId: targetWs,
                    sessionId: workerSessionId,
                    reused,
                    error: err instanceof Error ? err.message : String(err),
                  });
                  throw err;
                }
              },
              (error) => {
                ctx.signal.removeEventListener('abort', onAbort);
                resolve({ ok: false, nodeId: 'local', workspaceId: targetWs, sessionId: workerSessionId, reused, error });
              },
            );
            if ('error' in submitted) {
              ctx.signal.removeEventListener('abort', onAbort);
              resolve({ ok: false, nodeId: 'local', workspaceId: targetWs, sessionId: workerSessionId, reused, error: submitted.error });
            }
          });
        }
      : undefined;

    const shareRole = turnInput.principal?.kind === 'share' ? turnInput.principal.share.role : undefined;
    const mcpConfigPaths = resolveVpsMcpConfigPaths({
      dataDir,
      workDir: runDir,
      workspaceId: logicalWorkspaceId,
      isAdmin,
      shareRole,
    });
    try {
      const engine = await getWarmEngine(mcpConfigPaths);
      const turnTools = createVpsEngineTools({
        interactiveWorkers: turnInput.interactiveWorkers,
        storage,
        dataDir,
        workspaceId: logicalWorkspaceId,
        sessionId,
        workDir: runDir,
        ptyHub,
        principal: turnInput.principal,
        signal: ctx.signal,
        isAdmin,
        canEditMemory,
        scheduled,
        triggers,
        inbox,
        triggerDepth: turnInput.triggerDepth ?? 0,
        capabilityPort: relayCapabilityPort,
        onMutation,
        requestClarification: ctx.requestClarification,
        delegateTask,
        allowedWorkspaceId,
        federatedWorkspaces,
        resolveWorkspaceWorkDir: (targetWs) =>
          workspaceDirs.resolve(targetWs, undefined, turnInput.principal ?? { kind: 'admin' }),
      });
      if (replyImageTool) turnTools[replyImageTool.name] = replyImageTool;
      const workerRoutingGuidance = buildWorkerRoutingPromptGuidance(
        userText,
        sharedStructuredWorkerManager.listSnapshots({ sessionId })
          .filter(worker => !worker.ownerScopeId || worker.ownerScopeId === workspaceId),
      );
      const effectiveSystemPrompt = `${systemPrompt}\n\n${workerRoutingGuidance}`;
      const engineText = await engine.run(context, {
        provider: buildVpsLlmProvider(llmConfig),
        model: llmConfig.model,
        systemPrompt: effectiveSystemPrompt,
        tools: turnTools,
        abortSignal: ctx.signal,
        errorMode: 'throw',
        promptCacheKey: `${llmConfig.provider}:${llmConfig.model}:${sessionId}`,
        // Engine.run does not record step messages itself: without this the
        // next model call never sees its tool calls and results, and repeats them.
        onResponse: (messages) => {
          context.messages.push(...messages);
        },
        onText: (delta) => {
          fullAssistantText += delta;
          ctx.emit('text_delta', { delta });
          mirrorRoom();
        },
        onReasoning: (delta) => {
          ctx.emit('reasoning_delta', { delta });
        },
        onToolInputStart: (chunk) => {
          ctx.emit('tool_input_start', { id: chunk.id, toolName: chunk.toolName });
        },
        onToolInputDelta: (chunk) => {
          ctx.emit('tool_input_delta', { id: chunk.id, delta: chunk.delta });
        },
        onToolInputEnd: (chunk) => {
          ctx.emit('tool_input_end', { id: chunk.id });
        },
        onToolCall: (toolCall: { toolCallId?: string; toolName?: string; input?: unknown; args?: unknown }) => {
          const callId = typeof toolCall?.toolCallId === 'string' ? toolCall.toolCallId : `call-${++toolSeq}`;
          const name = typeof toolCall?.toolName === 'string' ? toolCall.toolName : 'unknown';
          const rawArgs = toolCall?.input ?? toolCall?.args;
          const args =
            rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
              ? (rawArgs as Record<string, unknown>)
              : {};
          toolStartedById.set(callId, Date.now());
          ctx.emit('tool_call', { toolCallId: callId, name, args });
          mirrorRoom(name, true);
        },
        onToolResult: (toolResult: {
          toolCallId?: string;
          toolName?: string;
          output?: unknown;
          result?: unknown;
          isError?: boolean;
        }) => {
          const callId = typeof toolResult?.toolCallId === 'string' ? toolResult.toolCallId : '';
          const name = typeof toolResult?.toolName === 'string' ? toolResult.toolName : 'unknown';
          const rawOut = toolResult?.output ?? toolResult?.result;
          const isError = Boolean(toolResult?.isError);
          const safeOut =
            !isError && name === 'delegate_to_workspace' && rawOut && typeof rawOut === 'object' && !Array.isArray(rawOut)
              ? (() => {
                  const rec = rawOut as Record<string, unknown>;
                  return typeof rec.summary === 'string' && rec.summary.length > 3000
                    ? { ...rec, summary: `${rec.summary.slice(0, 3000)}…` }
                    : rec;
                })()
              : rawOut;
          const serialized = serializeToolOutput(safeOut);
          const status = isError ? 'failed' : 'succeeded';
          const outcome = isError ? { error: serialized } : { result: serialized.slice(0, 4000) };
          if (callId) toolFinishedById.set(callId, Date.now());
          ctx.emit('tool_result', { toolCallId: callId, name, status, ...outcome });
          mirrorRoom(undefined, true);
        },
      });

      if (!fullAssistantText && engineText) {
        fullAssistantText = engineText;
        ctx.emit('text_delta', { delta: engineText });
      }
      const stopped = ctx.signal.aborted;
      await persistReply(stopped ? 'stopped' : undefined);
      return { ok: true, stopped, response: fullAssistantText };
    } catch (err) {
      const stopped = ctx.signal.aborted;
      const message = err instanceof Error ? err.message : String(err);
      // Keep the partial reply; losing it is worse than a failed marker.
      await persistReply(stopped ? 'stopped' : 'failed', stopped ? undefined : message).catch(() => undefined);
      return { ok: false, stopped, response: fullAssistantText, error: stopped ? 'Aborted' : message };
    }
  }

  async function handleChat(
    req: IncomingMessage,
    res: ServerResponse,
    principal: AuthPrincipal,
  ): Promise<void> {
    if (!canUseRuntime(principal)) {
      sendJson(res, 403, { ok: false, code: 'forbidden', message: 'Collaborator or admin role required for agent chat.' });
      return;
    }

    let body: {
      workspaceId?: string;
      sessionId?: string;
      message?: string;
      interactiveWorkers?: boolean;
      senderName?: string;
      clientId?: string;
      runId?: string;
      /** The workspace's folder on the VPS; remembered for clients that omit it. */
      cwd?: string;
      llm?: AgentLlmOverride;
      requestContext?: VpsTurnRequestContext;
      mentionedWorkspaceIds?: string[];
      attachments?: StoredChatAttachment[];
      truncateAt?: number;
      expectedRevision?: number | null;
      editBase?: { messageCount: number; lastRunId?: string };
      federatedWorkspaces?: unknown;
    };
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      return;
    }

    const llmConfig = resolveAgentLlmConfig(body.llm);
    if (!llmConfig) {
      sendJson(res, 503, {
        ok: false,
        code: 'agent_not_configured',
        message: 'VPS Agent 尚未配置模型，请点击右上角「模型设置」填写 API Key 和模型。',
      });
      return;
    }

    const tokenWs = tokenWorkspace(principal);
    const requestedWs = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : '';
    const wantsGlobal = requestedWs === GLOBAL_CHAT_SCOPE_ID && canUseGlobalChat(principal);
    const workspaceId = wantsGlobal ? GLOBAL_CHAT_SCOPE_ID : (tokenWs || requestedWs);
    if (!isSafeWorkspaceId(workspaceId) || (tokenWs && requestedWs && !wantsGlobal && requestedWs !== tokenWs)) {
      sendJson(res, 400, { ok: false, error: 'Valid workspaceId is required.' });
      return;
    }
    const storageScopeId = resolveStorageScopeId(principal, workspaceId);

    const userText = typeof body.message === 'string' ? body.message.trim() : '';
    const attachments = Array.isArray(body.attachments)
      ? body.attachments.filter(
          (item): item is StoredChatAttachment =>
            Boolean(item && typeof item === 'object' && typeof item.id === 'string' && typeof item.path === 'string' && item.path.trim()),
        )
      : [];
    if (!userText && attachments.length === 0) {
      sendJson(res, 400, { ok: false, error: 'message or attachments is required.' });
      return;
    }

    const sessionId =
      typeof body.sessionId === 'string' && body.sessionId.trim()
        ? body.sessionId.trim().slice(0, 128)
        : `vps-${Date.now()}-${randomUUID().slice(0, 6)}`;
    const requestedRunId = typeof body.runId === 'string' ? body.runId.trim().slice(0, 100) : '';
    if (requestedRunId.startsWith('desktop-')) {
      sendJson(res, 409, { ok: false, code: 'run_id_conflict', error: 'Reserved desktop run ID.' });
      return;
    }
    const respond = (runId: string) => {
      if (req.headers.accept?.split(',').some((type) => type.trim().split(';')[0] === 'application/json')) {
        sendJson(res, 200, { ok: true, runId });
      } else {
        runs.subscribe(req, res, runId, 0);
      }
    };
    const reattach = () => {
      const existingRun = requestedRunId ? runs.get(requestedRunId) : null;
      if (!existingRun) return false;
      // A client retrying a start whose response was lost re-attaches instead of running twice.
      if (existingRun.workspaceId !== storageScopeId || existingRun.sessionId !== sessionId) {
        sendJson(res, 409, { ok: false, code: 'run_id_conflict', error: 'runId is already used by another conversation.' });
        return true;
      }
      respond(requestedRunId);
      return true;
    };
    if (reattach()) return;
    const runId = requestedRunId || randomUUID();
    const rawClientId =
      typeof body.clientId === 'string' && body.clientId.trim()
        ? body.clientId.trim().slice(0, 64)
        : `vps-agent-${principal.kind}`;
    const scopedClientId = scopeClientId(principal, rawClientId);
    let edit: ConversationEdit | undefined;
    if (body.truncateAt !== undefined) {
      const truncateAt = body.truncateAt;
      let base;
      try {
        base = await storage.conversations.read(storageScopeId, sessionId);
      } catch {
        sendJson(res, 503, { ok: false, code: 'CHAT_RECOVERY_REJECTED', error: 'Could not read conversation.' });
        return;
      }
      if (reattach()) return;
      const history = extractStoredMessages(base);
      const { editBase } = body;
      if (!base || !Number.isSafeInteger(truncateAt) || history[truncateAt]?.role !== 'user'
        || history.length !== base.messages.length
        || (editBase !== undefined && (!editBase || editBase.messageCount !== history.length
          || (editBase.lastRunId !== undefined && editBase.lastRunId !== history.at(-1)?.runId)))
        || (body.expectedRevision !== undefined && body.expectedRevision !== base.revision)) {
        sendJson(res, 409, { ok: false, code: 'CHAT_RECOVERY_REJECTED', error: 'Conversation changed. Refresh before editing.' });
        return;
      }
      edit = { truncateAt, revision: base.revision, generation: base.generation };
    }
    const durableRecord: DurableAgentRunRecord = {
      runId,
      workspaceId: storageScopeId,
      sessionId,
      clientId: scopedClientId,
      senderName: resolvePrincipalName(principal, body.senderName),
      prompt: userText,
      createdAt: Date.now(),
      request: JSON.parse(JSON.stringify({
        cwd: body.cwd,
        interactiveWorkers: body.interactiveWorkers === true,
        requestContext: body.requestContext,
        mentionedWorkspaceIds: body.mentionedWorkspaceIds,
        attachments,
        truncateAt: body.truncateAt,
        edit,
        isGlobalScope: wantsGlobal,
        principal: principal.kind === 'admin'
          ? { kind: 'admin' }
          : { kind: 'share', share: { ...principal.share, token: undefined } },
      })),
    };
    const runDir = await workspaceDirs.resolve(wantsGlobal && tokenWs ? tokenWs : workspaceId, body.cwd, principal);
    const sessionKey = `${storageScopeId}:${sessionId}`;
    if (principal.kind === 'admin') {
      await triggers.cancelSessionFollowups(storageScopeId, sessionId).catch(() => undefined);
    }
    try {
      await persistAgentRun(storage, durableRecord);
    } catch (error) {
      sendJson(res, 503, { ok: false, code: 'run_persistence_failed', error: error instanceof Error ? error.message : String(error) });
      return;
    }
    // No await between the final ownership checks and submit.
    if (reattach()) return;
    sharedStructuredWorkerManager.resetAutoRelayCount(sessionKey);
    lastWorkerSessionContext.set(sessionKey, {
      interactiveWorkers: body.interactiveWorkers === true,
      llmConfig,
      runDir,
      storageScopeId,
      principal,
      isGlobalScope: wantsGlobal,
    });
    const submitted = runs.submit({
      runId,
      workspaceId: storageScopeId,
      sessionId,
      clientId: scopedClientId,
      senderName: resolvePrincipalName(principal, body.senderName),
      prompt: userText,
    }, (ctx) => executeRun(ctx, llmConfig, runDir, {
      interactiveWorkers: body.interactiveWorkers === true,
      requestContext: body.requestContext,
      mentionedWorkspaceIds: body.mentionedWorkspaceIds,
      attachments: attachments.length > 0 ? attachments : undefined,
      edit,
      principal,
      isGlobalScope: wantsGlobal,
      ...(wantsGlobal
        ? {
            federatedWorkspaces: sanitizeFederatedWorkspaces(body.federatedWorkspaces).map((fed) => {
              const p = authenticateToken?.(fed.token);
              const localAuthorized = Boolean(
                p && (p.kind === 'admin' || (p.share.role !== 'viewer' && p.share.workspaceId === fed.workspaceId)),
              );
              return localAuthorized ? { ...fed, localAuthorized: true } : fed;
            }),
          }
        : {}),
    }));
    if ('error' in submitted) {
      await removePersistedAgentRun(storage, durableRecord).catch(() => undefined);
      sendJson(res, 429, { ok: false, code: 'queue_full', error: submitted.error });
      return;
    }
    respond(runId);
  }

  const lastWorkerSessionContext = new Map<
    string,
    {
      llmConfig: Parameters<typeof executeRun>[1];
      runDir: string;
      storageScopeId: string;
      interactiveWorkers: boolean;
      principal: AuthPrincipal;
      isGlobalScope: boolean;
    }
  >();

  const restorePersistedRuns = async (): Promise<void> => {
    const llmConfig = resolveAgentLlmConfig();
    if (!llmConfig) return;
    const records = await loadPersistedAgentRuns(storage).catch(() => []);
    for (const record of records) {
      if (runs.get(record.runId)) continue;
      const request = record.request;
      const rawPrincipal = request.principal as { kind?: unknown; share?: Record<string, unknown> } | undefined;
      const principal: AuthPrincipal = rawPrincipal?.kind === 'share'
        ? { kind: 'share', share: { ...(rawPrincipal.share ?? {}), token: '' } as ShareTokenRecord }
        : { kind: 'admin' };
      const runDir = await workspaceDirs.resolve(record.workspaceId, typeof request.cwd === 'string' ? request.cwd : undefined, principal).catch(() => workDir);
      runs.submit({
        runId: record.runId,
        workspaceId: record.workspaceId,
        sessionId: record.sessionId,
        clientId: record.clientId,
        senderName: record.senderName,
        prompt: record.prompt,
      }, (ctx) => executeRun(ctx, llmConfig, runDir, {
        interactiveWorkers: request.interactiveWorkers === true,
        requestContext: request.requestContext as VpsTurnRequestContext | undefined,
        mentionedWorkspaceIds: request.mentionedWorkspaceIds as string[] | undefined,
        attachments: request.attachments as StoredChatAttachment[] | undefined,
        edit: request.edit as ConversationEdit | undefined,
        principal,
        isGlobalScope: request.isGlobalScope === true,
      }));
    }
  };
  void restorePersistedRuns();

  const unsubscribeWorkerFinish = sharedStructuredWorkerManager.onDidFinish((snapshot) => {
    if (!snapshot.sessionId) return;
    const directKey = `${snapshot.workspaceId || GLOBAL_CHAT_SCOPE_ID}:${snapshot.sessionId}`;
    const matchedEntry = snapshot.ownerScopeId
      ? lastWorkerSessionContext.get(`${snapshot.ownerScopeId}:${snapshot.sessionId}`)
      : lastWorkerSessionContext.get(directKey) ??
      [...lastWorkerSessionContext.entries()].find(([k]) => k.endsWith(`:${snapshot.sessionId}`))?.[1];
    if (!matchedEntry) return;
    const sessionKey = `${matchedEntry.storageScopeId}:${snapshot.sessionId}`;
    if (!sharedStructuredWorkerManager.consumeAutoRelayBudget(sessionKey, 5)) return;
    const wakeupPrompt = formatWorkerCompletionPrompt(snapshot);
    runs.submit(
      {
        runId: randomUUID(),
        workspaceId: matchedEntry.storageScopeId,
        sessionId: snapshot.sessionId,
        clientId: 'worker-auto-relay',
        senderName: 'Worker Auto-Relay',
        prompt: wakeupPrompt,
      },
      (ctx) =>
        executeRun(ctx, matchedEntry.llmConfig, matchedEntry.runDir, {
          interactiveWorkers: matchedEntry.interactiveWorkers,
          principal: matchedEntry.principal,
          isGlobalScope: matchedEntry.isGlobalScope,
        }),
    );
  });

  function controlTarget(principal: AuthPrincipal, workspaceId: string, sessionId: string, runId?: string) {
    if (!runId) return runs.activeRun(workspaceId, sessionId);
    const run = principal.kind === 'admin' && runId.startsWith('desktop-') ? desktop.snapshot(runId) : runs.get(runId);
    return run?.workspaceId === workspaceId && (!sessionId || run.sessionId === sessionId) ? run : null;
  }

  function handleRuns(req: IncomingMessage, res: ServerResponse, url: URL, principal: AuthPrincipal): boolean {
    const tokenWs = tokenWorkspace(principal);
    const shareGlobalScope =
      principal.kind === 'share' && canUseGlobalChat(principal)
        ? resolveStorageScopeId(principal, GLOBAL_CHAT_SCOPE_ID)
        : '';
    const visible = (scopeId: string) =>
      !tokenWs || tokenWs === scopeId || (Boolean(shareGlobalScope) && scopeId === shareGlobalScope);

    if (url.pathname === '/v1/agent/runs') {
      if (url.searchParams.get('attention') === '1') {
        const scopes = new Map<string, string>();
        for (const id of url.searchParams.getAll('workspaceId')) {
          const storageId = resolveStorageScopeId(principal, id);
          if (!isSafeWorkspaceId(id) || !visible(storageId) || (tokenWs && id !== tokenWs && id !== GLOBAL_CHAT_SCOPE_ID)) {
            sendJson(res, 403, { ok: false, error: 'Invalid scope' });
            return true;
          }
          scopes.set(storageId, id);
        }
        const local = principal.kind === 'admin' ? desktop.activeSessions() : [];
        sendJson(res, 200, { ok: true, attention: runs.attention(scopes, local) });
        return true;
      }
      const requestedWs = url.searchParams.get('workspaceId')?.trim() || '';
      const wantsGlobal = requestedWs === GLOBAL_CHAT_SCOPE_ID && canUseGlobalChat(principal);
      const workspaceId = wantsGlobal ? GLOBAL_CHAT_SCOPE_ID : (tokenWs || requestedWs);
      const storageScopeId = resolveStorageScopeId(principal, workspaceId);
      const sessionId = url.searchParams.get('sessionId')?.trim() || '';
      if (!isSafeWorkspaceId(workspaceId) || !visible(storageScopeId)) {
        sendJson(res, 400, { ok: false, error: 'Valid workspaceId is required.' });
        return true;
      }
      const local = principal.kind === 'admin' ? desktop.activeSessions(storageScopeId) : [];
      if (!sessionId) {
        sendJson(res, 200, {
          ok: true,
          workspaceId,
          conversationSessionIds: [...runs.activeSessions(storageScopeId), ...local.map((run) => run.sessionId)],
        });
        return true;
      }
      const active = runs.activeRun(storageScopeId, sessionId);
      sendJson(res, 200, {
        ok: true,
        active: active ? runs.snapshot(active.runId) : local.find((run) => run.sessionId === sessionId) ?? null,
        queued: runs.queued(storageScopeId, sessionId),
      });
      return true;
    }

    const match = /^\/v1\/agent\/runs\/([^/]+)(\/events)?$/.exec(url.pathname);
    if (!match) return false;
    const runId = decodeURIComponent(match[1]);
    const source = principal.kind === 'admin' && runId.startsWith('desktop-') ? desktop : runs;
    const info = source.snapshot(runId);
    if (!info || !visible(info.workspaceId)) {
      sendJson(res, 404, { ok: false, code: 'not_found', error: 'Run not found or expired.' });
      return true;
    }
    if (!match[2]) {
      sendJson(res, 200, { ok: true, run: info });
      return true;
    }
    const lastEventId = Number(req.headers['last-event-id']);
    const afterParam = Number(url.searchParams.get('after'));
    const after = Number.isFinite(afterParam) && afterParam > 0
      ? afterParam
      : Number.isFinite(lastEventId) && lastEventId > 0 ? lastEventId : 0;
    source.subscribe(req, res, runId, after);
    return true;
  }

  return {
    handleRequest: async (req, res, url, principal) => {
      if (req.method === 'POST' && url.pathname === '/v1/agent/desktop') {
        await desktop.handle(req, res, principal);
        return true;
      }
      if (req.method === 'GET' && url.pathname === '/v1/agent/status') {
        const cfg = resolveAgentLlmConfig();
        const requestedWs = url.searchParams.get('workspaceId')?.trim() || '';
        const targetWs = tokenWorkspace(principal) || (isSafeWorkspaceId(requestedWs) ? requestedWs : '');
        const cwd = targetWs ? await workspaceDirs.resolve(targetWs, undefined, principal) : undefined;
        const skills = await listVpsSkills(cwd ?? workDir, principal.kind === 'admin', dataDir);
        sendJson(res, 200, {
          ok: true,
          configured: Boolean(cfg),
          ...(cfg ? { provider: cfg.provider, model: cfg.model, baseUrl: cfg.baseUrl } : {}),
          ...(cwd ? { cwd } : {}),
          skillsCount: skills.length,
        });
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/v1/agent/config') {
        if (principal.kind !== 'admin') {
          sendJson(res, 403, { ok: false, error: 'Admin token required to save VPS-wide model config.' });
          return true;
        }
        try {
          const body = await readJsonBody<AgentLlmOverride>(req);
          saveAgentLlmConfigToEnvFile(body);
          const cfg = resolveAgentLlmConfig();
          sendJson(res, 200, {
            ok: true,
            configured: Boolean(cfg),
            ...(cfg ? { provider: cfg.provider, model: cfg.model, baseUrl: cfg.baseUrl } : {}),
          });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/v1/agent/models') {
        if (!canUseRuntime(principal)) {
          sendJson(res, 403, { ok: false, error: 'forbidden' });
          return true;
        }
        try {
          const body = await readJsonBody<AgentLlmOverride>(req);
          const cfg = resolveAgentLlmConfig(body);
          if (!cfg) {
            sendJson(res, 400, { ok: false, error: 'API Key is required to fetch models.' });
            return true;
          }
          const modelsUrl =
            cfg.provider === 'anthropic'
              ? cfg.baseUrl.endsWith('/v1/models')
                ? cfg.baseUrl
                : `${cfg.baseUrl}/v1/models`
              : cfg.baseUrl.endsWith('/models')
                ? cfg.baseUrl
                : `${cfg.baseUrl}/models`;
          const headers: Record<string, string> =
            cfg.provider === 'anthropic'
              ? { 'x-api-key': cfg.apiKey, 'anthropic-version': '2023-06-01' }
              : { Authorization: `Bearer ${cfg.apiKey}` };
          const upstream = await fetch(modelsUrl, { headers, signal: AbortSignal.timeout(10_000) });
          if (!upstream.ok) {
            const text = await upstream.text().catch(() => '');
            sendJson(res, 502, {
              ok: false,
              error: `Upstream HTTP ${upstream.status}: ${text.slice(0, 200)}`,
            });
            return true;
          }
          const json = (await upstream.json()) as {
            data?: Array<{ id?: string; display_name?: string }>;
            models?: Array<{ id?: string; name?: string }>;
          };
          const rawList = Array.isArray(json.data)
            ? json.data.map((m) => m.id).filter((id): id is string => typeof id === 'string' && Boolean(id))
            : Array.isArray(json.models)
              ? json.models
                  .map((m) => m.id || m.name)
                  .filter((id): id is string => typeof id === 'string' && Boolean(id))
              : [];
          const models = Array.from(new Set(rawList)).sort((a, b) => a.localeCompare(b));
          sendJson(res, 200, { ok: true, models });
        } catch (err) {
          sendJson(res, 502, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return true;
      }

      if (req.method === 'GET' && url.pathname === '/v1/agent/skills') {
        const requestedWs = url.searchParams.get('workspaceId')?.trim() || '';
        const targetWs = tokenWorkspace(principal) || (isSafeWorkspaceId(requestedWs) ? requestedWs : '');
        const cwd = targetWs ? await workspaceDirs.resolve(targetWs, undefined, principal) : workDir;
        const includeUserSkills = principal.kind === 'admin';
        const skills = await listVpsSkills(cwd, includeUserSkills, dataDir, true);
        sendJson(res, 200, { ok: true, dir: join(cwd, '.pulse-coder', 'skills'), skills });
        return true;
      }

      if (url.pathname === '/v1/agent/prompt-profile') {
        if (principal.kind !== 'admin') {
          sendJson(res, 403, { ok: false, error: 'Admin access required for prompt profile.' });
          return true;
        }
        if (req.method === 'GET') {
          sendJson(res, 200, { ok: true, profile: await readVpsPromptProfile(dataDir) });
          return true;
        }
        if (req.method === 'PUT' || req.method === 'POST') {
          try {
            const body = await readJsonBody<Partial<VpsPromptProfile>>(req);
            sendJson(res, 200, { ok: true, profile: await saveVpsPromptProfile(dataDir, body) });
          } catch (err) {
            sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
          }
          return true;
        }
        if (req.method === 'DELETE') {
          sendJson(res, 200, { ok: true, profile: await resetVpsPromptProfile(dataDir) });
          return true;
        }
      }

      if (url.pathname === '/v1/agent/memory') {
        const requestedScope = url.searchParams.get('scope')?.trim() || 'workspace';
        const requestedWs = url.searchParams.get('workspaceId')?.trim() || '';
        const scopedWs = tokenWorkspace(principal);
        if (requestedScope === 'global' && principal.kind !== 'admin') {
          sendJson(res, 403, { ok: false, error: 'Admin access required for global memory.' });
          return true;
        }
        const targetWs = scopedWs || requestedWs;
        if (requestedScope !== 'global' && !isSafeWorkspaceId(targetWs)) {
          sendJson(res, 400, { ok: false, error: 'Valid workspaceId is required for workspace memory.' });
          return true;
        }
        const memScope: VpsMemoryScope =
          requestedScope === 'global' ? { kind: 'global' } : { kind: 'workspace', workspaceId: targetWs };
        if (req.method === 'GET') {
          sendJson(res, 200, { ok: true, entries: await listVpsMemory(dataDir, memScope) });
          return true;
        }
        const canEdit = principal.kind === 'admin' || principal.share.role !== 'viewer';
        if (!canEdit) {
          sendJson(res, 403, { ok: false, error: 'Read-only role cannot modify memory.' });
          return true;
        }
        if (req.method === 'POST') {
          try {
            const body = await readJsonBody<{ content?: string; kind?: VpsMemoryKind }>(req);
            const saved = await saveVpsMemory(dataDir, memScope, body.content ?? '', body.kind ?? 'note');
            sendJson(res, 200, { ok: true, ...saved });
          } catch (err) {
            sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
          }
          return true;
        }
        if (req.method === 'DELETE') {
          const query = url.searchParams.get('id')?.trim() || url.searchParams.get('query')?.trim() || '';
          const result = await forgetVpsMemory(dataDir, memScope, query);
          sendJson(res, 200, { ok: true, ...result });
          return true;
        }
      }

      if (req.method === 'GET' && url.pathname.startsWith('/v1/agent/runs')) {
        if (!canUseRuntime(principal)) {
          sendJson(res, 403, { ok: false, error: 'forbidden' });
          return true;
        }
        return handleRuns(req, res, url, principal);
      }

      if (req.method === 'POST' && url.pathname === '/v1/agent/abort') {
        if (!canUseRuntime(principal)) {
          sendJson(res, 403, { ok: false, error: 'forbidden' });
          return true;
        }
        try {
          const body = await readJsonBody<{ workspaceId?: string; sessionId?: string; runId?: string }>(req);
          const requestedWs = body.workspaceId?.trim() ?? '';
          const wsId =
            requestedWs === GLOBAL_CHAT_SCOPE_ID && canUseGlobalChat(principal)
              ? resolveStorageScopeId(principal, GLOBAL_CHAT_SCOPE_ID)
              : (tokenWorkspace(principal) || requestedWs);
          const sessionId = body.sessionId?.trim() ?? '';
          const target = controlTarget(principal, wsId, sessionId, body.runId?.trim());
          const aborted = target?.runId.startsWith('desktop-')
            ? await desktop.command(target.runId, { kind: 'abort' })
            : target ? runs.abort(target.runId) : false;
          sendJson(res, 200, { ok: true, aborted, ...(target ? { runId: target.runId } : {}) });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/v1/agent/clarify') {
        if (!canUseRuntime(principal)) {
          sendJson(res, 403, { ok: false, error: 'forbidden' });
          return true;
        }
        try {
          const body = await readJsonBody<{
            workspaceId?: string;
            sessionId?: string;
            runId?: string;
            requestId?: string;
            answer?: string;
          }>(req);
          const requestedWs = body.workspaceId?.trim() ?? '';
          const wsId =
            requestedWs === GLOBAL_CHAT_SCOPE_ID && canUseGlobalChat(principal)
              ? resolveStorageScopeId(principal, GLOBAL_CHAT_SCOPE_ID)
              : (tokenWorkspace(principal) || requestedWs);
          const sessionId = body.sessionId?.trim() ?? '';
          const requestId = body.requestId?.trim() ?? '';
          const answer = typeof body.answer === 'string' ? body.answer : '';
          if (!wsId || !requestId) {
            sendJson(res, 400, { ok: false, error: 'workspaceId and requestId are required.' });
            return true;
          }
          const target = controlTarget(principal, wsId, sessionId, body.runId?.trim());
          const answered = target?.runId.startsWith('desktop-')
            ? await desktop.command(target.runId, { kind: 'clarify', requestId, answer })
            : target ? runs.answerClarification(target.runId, requestId, answer) : false;
          sendJson(res, answered ? 200 : 404, {
            ok: answered,
            ...(answered ? {} : { error: 'No matching pending clarification request.' }),
          });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return true;
      }

      if (await scheduled.handleRequest(req, res, url, principal)) {
        return true;
      }

      if (await triggers.handleRequest(req, res, url, principal)) {
        return true;
      }

      if (await inbox.handleRequest(req, res, url, principal)) {
        return true;
      }

      if (req.method === 'POST' && url.pathname === '/v1/agent/chat') {
        await handleChat(req, res, principal);
        return true;
      }

      return false;
    },
    close: () => {
      unsubscribeWorkerFinish();
      triggers.close();
      scheduled.close();
      desktop.close();
      runs.close();
      for (const entry of warmEngines.values()) {
        void entry.enginePromise.then((engine) => engine.dispose()).catch(() => undefined);
      }
      warmEngines.clear();
    },
  };
}
