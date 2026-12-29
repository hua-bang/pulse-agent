import { randomUUID } from 'node:crypto';
import {
  createDesktopCapabilityTools,
  type AgentCapabilityPort,
} from '@pulse-coder/canvas-agent-tools';
import type { PulseStorage } from '@pulse-coder/storage';
import type { Tool } from 'pulse-coder-engine';
import { z } from 'zod';
import { executeCanvasAgentTool, type CanvasAgentToolName } from './agent-canvas-tools.js';
import type { DelegationRequest, DelegationResult, FederatedWorkspaceRef } from './agent-delegate.js';
import {
  forgetVpsMemory,
  listVpsMemory,
  saveVpsMemory,
  type VpsMemoryKind,
  type VpsMemoryScope,
} from './agent-memory.js';
import type { VpsInboxController } from './agent-inbox.js';
import type { AgentRunClarificationRequest } from './agent-runs.js';
import type { VpsScheduledController, VpsScheduledSchedule } from './agent-scheduled.js';
import { loadVpsSkill } from './agent-skills.js';
import type { VpsTriggerController, VpsTriggerProbe } from './agent-triggers.js';
import { fetchWebPage, searchWeb } from './agent-web-tools.js';
import { createVpsWorkerTools } from './agent-worker-tools.js';
import type { PtyHub } from './pty-hub.js';
import { GLOBAL_CHAT_SCOPE_ID, type AuthPrincipal } from './shares.js';
import { executeRemoteBuiltinTool, type RemoteBuiltinToolName } from './tools-rpc.js';

export interface VpsEngineToolsContext {
  storage: PulseStorage;
  dataDir?: string;
  workspaceId: string;
  sessionId?: string;
  batchId?: string;
  workDir: string;
  ptyHub?: PtyHub;
  interactiveWorkers?: boolean;
  principal?: AuthPrincipal;
  signal: AbortSignal;
  isAdmin?: boolean;
  canEditMemory?: boolean;
  scheduled?: VpsScheduledController;
  triggers?: VpsTriggerController;
  inbox?: VpsInboxController;
  triggerDepth?: number;
  capabilityPort?: AgentCapabilityPort;
  onMutation?: () => void;
  requestClarification?: (request: AgentRunClarificationRequest) => Promise<string>;
  delegateTask?: (request: DelegationRequest) => Promise<DelegationResult>;
  allowedWorkspaceId?: string;
  federatedWorkspaces?: FederatedWorkspaceRef[];
  resolveWorkspaceWorkDir?: (targetWorkspaceId: string) => Promise<string>;
}

export function createVpsEngineTools(ctx: VpsEngineToolsContext): Record<string, Tool> {
  const {
    storage,
    dataDir,
    workspaceId,
    workDir,
    signal,
    scheduled,
    triggers,
    inbox,
    triggerDepth = 0,
    capabilityPort,
    onMutation,
    allowedWorkspaceId,
    federatedWorkspaces,
    resolveWorkspaceWorkDir,
  } = ctx;
  const isAdmin = ctx.isAdmin ?? !allowedWorkspaceId;
  const canEditMemory = ctx.canEditMemory ?? isAdmin;
  const isGlobalScope = !workspaceId || workspaceId === GLOBAL_CHAT_SCOPE_ID;

  const runBuiltin = (name: RemoteBuiltinToolName) => async (input: Record<string, unknown>) =>
    executeRemoteBuiltinTool(name, input, workDir, signal);

  const runCanvas = (name: CanvasAgentToolName) => async (input: Record<string, unknown>) =>
    executeCanvasAgentTool(name, input, storage, workspaceId, onMutation, allowedWorkspaceId, federatedWorkspaces);

  return {
    bash: {
      name: 'bash',
      description:
        'Run a shell command in the VPS workspace directory. Use for running tests, scripts, git, builds, or inspecting the environment.',
      inputSchema: z.object({
        command: z.string().describe('Shell command to execute via /bin/bash.'),
        cwd: z.string().optional().describe('Optional working directory override.'),
        timeout: z.number().optional().describe('Optional timeout in milliseconds (default 120000).'),
      }),
      execute: runBuiltin('bash'),
    },
    read: {
      name: 'read',
      description: 'Read a text file from the VPS workspace with optional line range.',
      inputSchema: z.object({
        filePath: z.string().describe('Relative or absolute file path.'),
        offset: z.number().optional().describe('1-based start line number.'),
        limit: z.number().optional().describe('Maximum number of lines to read.'),
      }),
      execute: runBuiltin('read'),
    },
    write: {
      name: 'write',
      description: 'Create or overwrite a text file in the VPS workspace.',
      inputSchema: z.object({
        filePath: z.string().describe('Relative or absolute file path.'),
        content: z.string().describe('Full file content to write.'),
      }),
      execute: runBuiltin('write'),
    },
    edit: {
      name: 'edit',
      description: 'Replace an exact text snippet inside an existing file.',
      inputSchema: z.object({
        filePath: z.string().describe('Relative or absolute file path.'),
        oldString: z.string().describe('Exact text to find.'),
        newString: z.string().describe('Replacement text.'),
        replaceAll: z.boolean().optional().describe('Replace all occurrences if true.'),
      }),
      execute: runBuiltin('edit'),
    },
    ls: {
      name: 'ls',
      description: 'List files and directories inside a path.',
      inputSchema: z.object({
        path: z.string().optional().describe('Directory path (defaults to workspace root).'),
      }),
      execute: runBuiltin('ls'),
    },
    grep: {
      name: 'grep',
      description: 'Search text or regex pattern across files in the VPS workspace.',
      inputSchema: z.object({
        pattern: z.string().describe('Regex or literal search pattern.'),
        path: z.string().optional().describe('Directory or file to search (defaults to workspace root).'),
        include: z.string().optional().describe('Optional file glob filter (e.g. "*.ts").'),
      }),
      execute: runBuiltin('grep'),
    },
    canvas_list_workspaces: {
      name: 'canvas_list_workspaces',
      description:
        'List all Pulse Canvas workspaces available on this VPS (id and name). Use in global scope before calling other canvas_* tools with workspaceId.',
      inputSchema: z.object({}),
      execute: runCanvas('canvas_list_workspaces'),
    },
    canvas_get_overview: {
      name: 'canvas_get_overview',
      description:
        'List all nodes (id, type, title, position, preview) and edges on a Pulse Canvas workspace.',
      inputSchema: z.object({
        workspaceId: z.string().optional().describe('Target workspace ID (required when in global scope).'),
      }),
      execute: runCanvas('canvas_get_overview'),
    },
    canvas_read_node: {
      name: 'canvas_read_node',
      description: 'Read the full content and metadata of a specific canvas node by nodeId.',
      inputSchema: z.object({
        workspaceId: z.string().optional().describe('Target workspace ID (required when in global scope).'),
        nodeId: z.string().describe('Target canvas node ID.'),
      }),
      execute: runCanvas('canvas_read_node'),
    },
    canvas_create_node: {
      name: 'canvas_create_node',
      description:
        'Create a new card/node on the Pulse Canvas (text note, frame, url/iframe, file, mindmap, terminal, or image) and optionally connect it from an existing node. For launching Claude Code, Codex, or Pi coding agents, use canvas_create_agent_node instead of terminal.',
      inputSchema: z.object({
        workspaceId: z.string().optional().describe('Target workspace ID (required when in global scope).'),
        type: z
          .enum(['text', 'frame', 'url', 'iframe', 'file', 'mindmap', 'terminal', 'image'])
          .optional()
          .describe('Node type (default: text).'),
        title: z.string().describe('Node title.'),
        content: z.string().optional().describe('Markdown content for text/file nodes.'),
        url: z.string().optional().describe('URL for url/iframe nodes.'),
        filePath: z.string().optional().describe('Workspace file path or pulse-remote URI for file/image nodes.'),
        children: z.array(z.string()).optional().describe('Initial top-level branch labels for mindmap nodes.'),
        cwd: z.string().optional().describe('Working directory for terminal nodes.'),
        color: z.string().optional().describe('Optional accent color key.'),
        x: z.number().optional().describe('Optional x coordinate.'),
        y: z.number().optional().describe('Optional y coordinate.'),
        width: z.number().optional().describe('Optional width.'),
        height: z.number().optional().describe('Optional height.'),
        connectFromNodeId: z.string().optional().describe('Optional source node ID to connect an edge from.'),
        edgeLabel: z.string().optional().describe('Optional label for the created edge.'),
      }),
      execute: runCanvas('canvas_create_node'),
    },
    canvas_create_agent_node: {
      name: 'canvas_create_agent_node',
      description:
        'Create and optionally auto-launch an AI coding agent node (Claude Code, Codex, or Pi) on the Pulse Canvas with a task prompt. Prefer this over a plain terminal node whenever the user asks to launch Claude, Codex, or Pi.',
      inputSchema: z.object({
        workspaceId: z.string().optional().describe('Target workspace ID (required when in global scope).'),
        title: z.string().optional().describe('Node title, e.g. "Claude: Weekly commit review".'),
        agentType: z.enum(['claude-code', 'codex', 'pi']).optional().describe('Agent CLI type (default: claude-code).'),
        cwd: z.string().optional().describe('Working directory on the host (defaults to workspace working directory).'),
        prompt: z.string().optional().describe('Initial task prompt piped to the agent.'),
        autoLaunch: z.boolean().optional().describe('Launch immediately (default: true when prompt is provided).'),
        agentArgs: z.string().optional().describe('Optional extra CLI arguments.'),
        x: z.number().optional().describe('Optional x coordinate.'),
        y: z.number().optional().describe('Optional y coordinate.'),
      }),
      execute: async (input: Record<string, unknown>) => {
        const explicitCwd = typeof input.cwd === 'string' && input.cwd.trim() ? input.cwd.trim() : '';
        const targetWs =
          typeof input.workspaceId === 'string' && input.workspaceId.trim() ? input.workspaceId.trim() : workspaceId;
        const canResolveTarget =
          Boolean(targetWs) &&
          targetWs !== GLOBAL_CHAT_SCOPE_ID &&
          (!allowedWorkspaceId || targetWs === allowedWorkspaceId) &&
          Boolean(resolveWorkspaceWorkDir);
        const resolvedCwd =
          explicitCwd || (canResolveTarget && resolveWorkspaceWorkDir ? await resolveWorkspaceWorkDir(targetWs).catch(() => workDir) : workDir);
        return runCanvas('canvas_create_agent_node')({
          ...input,
          cwd: resolvedCwd,
        });
      },
    },
    canvas_update_node: {
      name: 'canvas_update_node',
      description: 'Update an existing canvas node title, markdown content, color, or geometry.',
      inputSchema: z.object({
        workspaceId: z.string().optional().describe('Optional target workspace ID (for global chat).'),
        nodeId: z.string().describe('Target canvas node ID.'),
        title: z.string().optional().describe('Updated title.'),
        content: z.string().optional().describe('Updated markdown content.'),
        color: z.string().optional().describe('Updated color.'),
        x: z.number().optional(),
        y: z.number().optional(),
        width: z.number().optional(),
        height: z.number().optional(),
      }),
      execute: runCanvas('canvas_update_node'),
    },
    canvas_delete_node: {
      name: 'canvas_delete_node',
      description: 'Delete a canvas node and its connected edges.',
      inputSchema: z.object({
        workspaceId: z.string().optional().describe('Optional target workspace ID (for global chat).'),
        nodeId: z.string().describe('Target canvas node ID.'),
      }),
      execute: runCanvas('canvas_delete_node'),
    },
    canvas_create_edge: {
      name: 'canvas_create_edge',
      description: 'Connect two canvas nodes with a directed edge.',
      inputSchema: z.object({
        workspaceId: z.string().optional().describe('Optional target workspace ID (for global chat).'),
        fromNode: z.string().describe('Source node ID.'),
        toNode: z.string().describe('Target node ID.'),
        label: z.string().optional().describe('Optional edge label.'),
      }),
      execute: runCanvas('canvas_create_edge'),
    },
    canvas_delete_edge: {
      name: 'canvas_delete_edge',
      description: 'Delete an edge between two canvas nodes by edgeId.',
      inputSchema: z.object({
        workspaceId: z.string().optional().describe('Optional target workspace ID (for global chat).'),
        edgeId: z.string().describe('Target canvas edge ID.'),
      }),
      execute: runCanvas('canvas_delete_edge'),
    },
    canvas_arrange_nodes: {
      name: 'canvas_arrange_nodes',
      description: 'Arrange canvas nodes cleanly in a grid, row, or column layout.',
      inputSchema: z.object({
        workspaceId: z.string().optional().describe('Optional target workspace ID (for global chat).'),
        nodeIds: z.array(z.string()).optional().describe('Optional subset of node IDs to arrange (defaults to all non-frame nodes).'),
        layout: z.enum(['grid', 'row', 'column']).optional().describe('Layout direction (default: grid).'),
        gap: z.number().optional().describe('Spacing in pixels between arranged nodes (default: 40).'),
      }),
      execute: runCanvas('canvas_arrange_nodes'),
    },
    ...(ctx.requestClarification
      ? (() => {
          const clarifyInputSchema = z.object({
            question: z.string().describe('Clear, concise question for the user.'),
            context: z.string().optional().describe('Optional brief context explaining why this input is needed.'),
            kind: z.enum(['clarification', 'approval']).optional().describe('Use approval for explicit yes/no confirmation.'),
            defaultAnswer: z.string().optional().describe('Fallback answer if the user skips or times out.'),
          });
          const executeClarify = async (input: {
            question: string;
            context?: string;
            kind?: 'clarification' | 'approval';
            defaultAnswer?: string;
          }) => {
            const answer = await ctx.requestClarification!({
              id: `clarify-${randomUUID().slice(0, 8)}`,
              question: input.question,
              ...(input.context ? { context: input.context } : {}),
              kind: input.kind ?? 'clarification',
              ...(input.defaultAnswer ? { defaultAnswer: input.defaultAnswer } : {}),
            });
            return { ok: true, answer };
          };
          return {
            clarify: {
              name: 'clarify',
              description:
                'Ask the user a focused clarifying question or request explicit confirmation before making a high-impact or ambiguous change. Pauses until the user replies.',
              inputSchema: clarifyInputSchema,
              execute: executeClarify,
            },
            // One-release compatibility alias for prompts referencing desktop `user_ask`.
            user_ask: {
              name: 'user_ask',
              defer_loading: true,
              description: 'Deprecated alias of `clarify`. Ask the user a clarifying question and wait for their reply.',
              inputSchema: clarifyInputSchema,
              execute: executeClarify,
            },
          };
        })()
      : {}),
    ...(ctx.delegateTask
      ? {
          delegate_to_workspace: {
            name: 'delegate_to_workspace',
            description:
              'Delegate a multi-step workspace task (running tests, editing code, investigating files, organizing a canvas) to a dedicated Worker Agent session on a local workspace or registered remote VPS node. Automatically reuses the same worker session for follow-ups in this global chat; use fast-path canvas_* tools directly for simple read-only lookups.',
            inputSchema: z.object({
              workspaceId: z.string().describe('Target workspace ID.'),
              task: z.string().describe('Clear, self-contained task instruction for the Worker Agent.'),
              nodeId: z
                .string()
                .optional()
                .describe('Optional remote VPS node ID from the registered nodes list (omit or "local" for this VPS).'),
              sessionId: z.string().optional().describe('Optional explicit worker session ID to continue.'),
              wait: z
                .boolean()
                .optional()
                .describe('Wait for worker completion and return its reply (default false: dispatches asynchronously in the background). Set true only when you must block and synthesize the worker reply directly.'),
            }),
            execute: async (input: DelegationRequest) => ctx.delegateTask!(input),
          },
        }
      : {}),
    ...(dataDir
      ? (() => {
          const resolveScope = (requested?: 'global' | 'workspace'): VpsMemoryScope => {
            if (!isAdmin) return { kind: 'workspace', workspaceId };
            if (isGlobalScope) return { kind: 'global' };
            return requested === 'global' ? { kind: 'global' } : { kind: 'workspace', workspaceId };
          };
          const kindSchema = z
            .enum(['preference', 'fact', 'decision', 'rule', 'note'])
            .optional()
            .describe('preference | fact | decision | rule | note (default).');
          return {
            memory_list: {
              name: 'memory_list',
              description: isAdmin
                ? 'List or search saved long-term memories (global personal + current workspace).'
                : 'List or search saved workspace shared memories.',
              inputSchema: z.object({
                query: z.string().optional().describe('Optional case-insensitive substring filter.'),
                ...(isAdmin && !isGlobalScope
                  ? { scope: z.enum(['all', 'workspace', 'global']).optional() }
                  : {}),
              }),
              execute: async (input: { query?: string; scope?: 'all' | 'workspace' | 'global' }) => {
                const q = input?.query?.trim().toLowerCase();
                const filter = <T extends { content: string }>(items: T[]) =>
                  q ? items.filter((e) => e.content.toLowerCase().includes(q)) : items;
                const wanted = !isAdmin ? 'workspace' : isGlobalScope ? 'global' : (input?.scope ?? 'all');
                const global =
                  isAdmin && (wanted === 'all' || wanted === 'global')
                    ? filter(await listVpsMemory(dataDir, { kind: 'global' }))
                    : undefined;
                const workspace =
                  !isGlobalScope && (wanted === 'all' || wanted === 'workspace')
                    ? filter(await listVpsMemory(dataDir, { kind: 'workspace', workspaceId }))
                    : undefined;
                return { ok: true, ...(global ? { global } : {}), ...(workspace ? { workspace } : {}) };
              },
            },
            ...(canEditMemory
              ? {
                  memory_save: {
                    name: 'memory_save',
                    description: isAdmin
                      ? 'Save a durable memory entry across sessions (defaults to workspace; set scope="global" for personal cross-workspace preferences/facts).'
                      : 'Save a durable shared project memory entry for this workspace.',
                    inputSchema: z.object({
                      content: z.string().min(1).describe('One distilled statement, max 500 chars.'),
                      ...(isAdmin && !isGlobalScope
                        ? { scope: z.enum(['workspace', 'global']).optional() }
                        : {}),
                      kind: kindSchema,
                    }),
                    execute: async (input: {
                      content: string;
                      scope?: 'workspace' | 'global';
                      kind?: VpsMemoryKind;
                    }) => {
                      const scope = resolveScope(input.scope);
                      const result = await saveVpsMemory(dataDir, scope, input.content, input.kind ?? 'note');
                      return { ok: true, scope: scope.kind, updatedExisting: result.updated, entry: result.entry };
                    },
                  },
                  memory_forget: {
                    name: 'memory_forget',
                    description: 'Remove a saved memory entry by id or matching substring.',
                    inputSchema: z.object({
                      idOrQuery: z.string().min(1).describe('Memory entry id or substring to remove.'),
                      ...(isAdmin && !isGlobalScope
                        ? { scope: z.enum(['workspace', 'global']).optional() }
                        : {}),
                    }),
                    execute: async (input: { idOrQuery: string; scope?: 'workspace' | 'global' }) => {
                      const scope = resolveScope(input.scope);
                      const result = await forgetVpsMemory(dataDir, scope, input.idOrQuery);
                      return { ok: true, scope: scope.kind, removed: result.removed };
                    },
                  },
                }
              : {}),
          };
        })()
      : {}),
    ...(isAdmin && scheduled
      ? (() => {
          const scheduleSchema = z.discriminatedUnion('kind', [
            z.object({ kind: z.literal('interval'), intervalMinutes: z.number().int().min(30) }),
            z.object({ kind: z.literal('daily'), timeOfDay: z.string().describe('HH:mm in 24-hour local time') }),
            z.object({
              kind: z.literal('weekly'),
              weekday: z.number().int().min(0).max(6).describe('0=Sun..6=Sat'),
              timeOfDay: z.string().describe('HH:mm in 24-hour local time'),
            }),
          ]);
          return {
            scheduled_list_tasks: {
              name: 'scheduled_list_tasks',
              description: 'List all 24/7 recurring scheduled tasks (briefings, reminders, checks) on this node.',
              inputSchema: z.object({}),
              execute: async () => ({ ok: true, tasks: await scheduled.listTasks() }),
            },
            scheduled_create_task: {
              name: 'scheduled_create_task',
              description: 'Create a 24/7 recurring scheduled task (daily, weekly, or interval >= 30m).',
              inputSchema: z.object({
                title: z.string().min(1).describe('Short task title.'),
                prompt: z.string().min(1).describe('Self-contained prompt the Super Agent will run on schedule.'),
                schedule: scheduleSchema,
                enabled: z.boolean().optional(),
              }),
              execute: async (input: {
                title: string;
                prompt: string;
                schedule: VpsScheduledSchedule;
                enabled?: boolean;
              }) => ({ ok: true, task: await scheduled.createTask(input) }),
            },
            scheduled_update_task: {
              name: 'scheduled_update_task',
              description: 'Update an existing scheduled task (title, prompt, schedule, or enabled).',
              inputSchema: z.object({
                taskId: z.string().min(1),
                title: z.string().optional(),
                prompt: z.string().optional(),
                schedule: scheduleSchema.optional(),
                enabled: z.boolean().optional(),
              }),
              execute: async (input: {
                taskId: string;
                title?: string;
                prompt?: string;
                schedule?: VpsScheduledSchedule;
                enabled?: boolean;
              }) => {
                const task = await scheduled.updateTask(input.taskId, input);
                return task ? { ok: true, task } : { ok: false, error: `Task not found: ${input.taskId}` };
              },
            },
            scheduled_delete_task: {
              name: 'scheduled_delete_task',
              description: 'Delete a scheduled task by taskId.',
              inputSchema: z.object({ taskId: z.string().min(1) }),
              execute: async (input: { taskId: string }) => ({
                ok: await scheduled.deleteTask(input.taskId),
              }),
            },
          };
        })()
      : {}),
    ...(isAdmin && triggers
      ? (() => {
          const probeSchema = z.discriminatedUnion('kind', [
            z.object({
              kind: z.literal('http'),
              url: z.string().min(1).describe('Target http:// or https:// URL to poll.'),
              method: z.enum(['GET', 'HEAD']).optional(),
              headers: z.record(z.string(), z.string()).optional(),
              mode: z.enum(['on_change', 'on_error', 'match_regex']),
              matchRegex: z.string().optional(),
              timeoutMs: z.number().int().min(1000).max(30000).optional(),
            }),
            z.object({
              kind: z.literal('command'),
              file: z.string().min(1).describe('Executable binary name (e.g. gh, git, df).'),
              args: z.array(z.string()).optional().describe('Argument array passed safely without shell interpolation.'),
              cwd: z.string().optional(),
              mode: z.enum(['on_nonzero', 'on_change', 'match_regex']),
              matchRegex: z.string().optional(),
              timeoutMs: z.number().int().min(1000).max(30000).optional(),
            }),
          ]);
          return {
            trigger_list: {
              name: 'trigger_list',
              description: 'List active Pull triggers (Heartbeat condition monitors and self-registered Follow-ups).',
              inputSchema: z.object({}),
              execute: async () => ({ ok: true, triggers: await triggers.listTriggers() }),
            },
            trigger_create_followup: {
              name: 'trigger_create_followup',
              description:
                'Schedule a one-shot delayed or conditional follow-up wakeup (e.g. recheck a PR CI in 5 minutes) when ending the current turn to wait asynchronously. Replaces any earlier pending follow-up in the same session; do not call this if you are already polling in the current turn.',
              inputSchema: z.object({
                title: z.string().min(1).describe('Short follow-up title.'),
                prompt: z.string().min(1).describe('Self-contained check/action prompt to run when woken up.'),
                delayMinutes: z.number().int().min(1).max(10080).describe('Minutes to wait before waking up.'),
                probe: probeSchema.optional().describe('Optional zero-token condition probe to check before waking LLM.'),
                maxRuns: z.number().int().min(1).max(10).optional().describe('Defaults to 1 (one-shot, auto-archived after running).'),
                workspaceId: z.string().optional(),
              }),
              execute: async (input: {
                title: string;
                prompt: string;
                delayMinutes: number;
                probe?: VpsTriggerProbe;
                maxRuns?: number;
                workspaceId?: string;
              }) => {
                const trigger = await triggers.createTrigger({
                  kind: 'followup',
                  title: input.title,
                  prompt: input.prompt,
                  delayMinutes: input.delayMinutes,
                  probe: input.probe,
                  maxRuns: input.maxRuns ?? 1,
                  workspaceId: input.workspaceId?.trim() || workspaceId,
                  sessionId: ctx.sessionId,
                  triggerDepth: triggerDepth + 1,
                });
                return { ok: true, trigger };
              },
            },
            trigger_create_heartbeat: {
              name: 'trigger_create_heartbeat',
              description:
                'Create a recurring zero-token Pull Heartbeat monitor (HTTP ETag/hash or read-only command). Stays silent when unchanged; wakes LLM only when condition matches.',
              inputSchema: z.object({
                title: z.string().min(1).describe('Short monitor title.'),
                prompt: z.string().min(1).describe('Instructions for the Agent when the probe matches.'),
                intervalMinutes: z.number().int().min(1).max(10080).describe('Polling interval in minutes (e.g. 5, 15, 30, 60).'),
                probe: probeSchema.describe('Zero-token HTTP or read-only command probe.'),
                cooldownSec: z.number().int().min(0).max(86400).optional().describe('Minimum seconds between LLM wakeups (default 120).'),
                workspaceId: z.string().optional(),
              }),
              execute: async (input: {
                title: string;
                prompt: string;
                intervalMinutes: number;
                probe: VpsTriggerProbe;
                cooldownSec?: number;
                workspaceId?: string;
              }) => {
                const trigger = await triggers.createTrigger({
                  kind: 'heartbeat',
                  title: input.title,
                  prompt: input.prompt,
                  intervalMinutes: input.intervalMinutes,
                  probe: input.probe,
                  cooldownSec: input.cooldownSec,
                  workspaceId: input.workspaceId?.trim() || workspaceId,
                  triggerDepth: triggerDepth + 1,
                });
                return { ok: true, trigger };
              },
            },
            trigger_cancel: {
              name: 'trigger_cancel',
              description: 'Delete/cancel a Pull trigger (heartbeat or follow-up) by triggerId.',
              inputSchema: z.object({ triggerId: z.string().min(1) }),
              execute: async (input: { triggerId: string }) => ({
                ok: await triggers.removeTrigger(input.triggerId),
              }),
            },
          };
        })()
      : {}),
    ...(isAdmin && inbox
      ? {
          inbox_list: {
            name: 'inbox_list',
            description: 'Inspect the async Super Agent Inbox (needs-you items, handled items, and quiet-skip count).',
            inputSchema: z.object({}),
            execute: async () => ({ ok: true, ...(await inbox.getSnapshot()) }),
          },
          inbox_add_item: {
            name: 'inbox_add_item',
            description:
              'File a structured card into the async Super Agent Inbox. Use bucket="needs-you" with optional one-click actions when the user needs to approve or decide; use bucket="handled" for completed background summaries.',
            inputSchema: z.object({
              bucket: z.enum(['needs-you', 'handled']),
              title: z.string().min(1),
              summary: z.string().min(1),
              sourceLabel: z.string().optional(),
              resolvedNote: z.string().optional(),
              actions: z
                .array(
                  z.object({
                    id: z.string().optional(),
                    label: z.string().min(1),
                    prompt: z.string().min(1),
                    primary: z.boolean().optional(),
                  }),
                )
                .max(4)
                .optional(),
            }),
            execute: async (input: {
              bucket: 'needs-you' | 'handled';
              title: string;
              summary: string;
              sourceLabel?: string;
              resolvedNote?: string;
              actions?: Array<{ id?: string; label: string; prompt: string; primary?: boolean }>;
            }) => {
              const item = await inbox.addItem({
                bucket: input.bucket,
                source: 'heartbeat',
                sourceLabel: input.sourceLabel || 'Super Agent',
                workspaceId,
                sessionId: ctx.sessionId,
                title: input.title,
                summary: input.summary,
                resolvedNote: input.resolvedNote,
                actions: input.actions?.map((a, i) => ({
                  id: a.id || `act-${i + 1}`,
                  label: a.label,
                  prompt: a.prompt,
                  primary: a.primary,
                })),
              });
              return { ok: true, item };
            },
          },
        }
      : {}),
    web_search: {
      name: 'web_search',
      defer_loading: true,
      description:
        'Search the live web for up-to-date information, documentation, news, or answers. Returns titles, URLs, and snippets.',
      inputSchema: z.object({
        query: z.string().min(1).describe('Search query keywords.'),
        limit: z.number().int().min(1).max(8).optional().describe('Max number of results (default 5).'),
      }),
      execute: async (input: { query: string; limit?: number }) =>
        searchWeb(input.query, { limit: input.limit, signal }),
    },
    web_fetch: {
      name: 'web_fetch',
      defer_loading: true,
      description:
        'Fetch and extract readable text from an http:// or https:// web page URL (for summarizing articles, reading docs, or checking links shared by the user).',
      inputSchema: z.object({
        url: z.string().min(1).describe('Target http:// or https:// URL to read.'),
        maxChars: z.number().int().min(500).max(32000).optional().describe('Max characters to return (default 12000).'),
      }),
      execute: async (input: { url: string; maxChars?: number }) =>
        fetchWebPage(input.url, { isAdmin, maxChars: input.maxChars, signal }),
    },
    load_skill: {
      name: 'load_skill',
      description: 'Load full instructions of a skill installed in .pulse-coder/skills/ by name.',
      inputSchema: z.object({
        name: z.string().describe('Skill name from the available skills list.'),
      }),
      execute: async (input: { name: string }) => {
        const detail = await loadVpsSkill(workDir, input.name, isAdmin, dataDir);
        return detail
          ? { ok: true, name: detail.name, description: detail.description, content: detail.content }
          : { ok: false, error: `Skill not found: ${input.name}` };
      },
    },
    ...(ctx.ptyHub
      ? createVpsWorkerTools({
          ptyHub: ctx.ptyHub,
          interactiveWorkers: ctx.interactiveWorkers,
          workspaceId,
          sessionId: ctx.sessionId,
          batchId: ctx.batchId,
          workDir,
          principal: ctx.principal,
        })
      : {}),
    ...(createDesktopCapabilityTools({
      workspaceId,
      allowedWorkspaceId,
      capabilityPort,
      includeMutating: isAdmin,
      signal,
    }) as Record<string, Tool>),
  };
}
