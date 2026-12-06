import { promises as fs } from 'fs';
import { join } from 'path';
import { z } from 'zod';
import { sendInputToAgentNode } from '../sessions/session-send';
import { readWorkspaceMeta } from '../workspace/workspace-meta';
import type { CanvasNode, CanvasTool } from './types';
import { loadCanvas, saveCanvas } from './_shared/canvas-io';
import { broadcastUpdate } from './_shared/broadcast';
import { CANVAS_NODE_DEFAULTS } from '../../../shared/canvas-node-defaults';
import { getRemoteWorkspaceConfig, isRemoteRuntimeEnabled } from '../../remote/config';
import {
  INLINE_PROMPT_THRESHOLD,
  placementIntentSchema,
  resolvePlacement,
  type PlacementIntent,
} from './_shared/layout/placement';

/**
 * Prepare inline vs file-backed prompt for a new agent node.
 * On remote/shared workspaces `cwd` belongs to the remote host (e.g. another
 * Mac's `/Users/...`), so never create local directories or fail with EACCES;
 * fall back cleanly to `inlinePrompt` instead.
 */
export async function prepareAgentNodePrompt(
  workspaceId: string,
  cwd: string,
  prompt: string,
): Promise<{ inlinePrompt: string; promptFile: string }> {
  if (!prompt) return { inlinePrompt: '', promptFile: '' };
  if (!cwd || prompt.length <= INLINE_PROMPT_THRESHOLD) {
    return { inlinePrompt: prompt, promptFile: '' };
  }
  const remoteConfig = getRemoteWorkspaceConfig(workspaceId);
  if (remoteConfig && isRemoteRuntimeEnabled(remoteConfig)) {
    return { inlinePrompt: prompt, promptFile: '' };
  }
  try {
    const promptFile = '.canvas-agent-task.md';
    await fs.mkdir(cwd, { recursive: true });
    await fs.writeFile(join(cwd, promptFile), prompt, 'utf-8');
    return { inlinePrompt: '', promptFile };
  } catch {
    return { inlinePrompt: prompt, promptFile: '' };
  }
}

export function createAgentTools(workspaceId: string): Record<string, CanvasTool> {
  return {
    canvas_create_agent_node: {
      name: 'canvas_create_agent_node',
      defer_loading: true,
      description:
        'Create and optionally auto-launch an AI agent node on the canvas. ' +
        'Use this when you need to delegate a task to another agent (Claude Code, Codex, or Pi). ' +
        'Set `prompt` with task instructions and relevant canvas context so the agent knows what to do. ' +
        'The prompt is piped directly to the agent as its initial prompt.',
      inputSchema: z.object({
        title: z.string().optional().describe('Node title (e.g. "Codex: Implement login").'),
        agentType: z.enum(['claude-code', 'codex', 'pi']).optional()
          .describe('Agent type. Defaults to "claude-code".'),
        cwd: z.string().optional()
          .describe('Working directory for the agent. Defaults to the workspace root folder when set; omit unless the agent needs to run outside the workspace root.'),
        prompt: z.string().optional()
          .describe('Task instructions and context for the agent. Written to .canvas-agent-task.md in cwd. Include relevant canvas content (file contents, PRDs, terminal output, etc.) so the agent has full context.'),
        autoLaunch: z.boolean().optional()
          .describe('Set to true to launch the agent immediately (default: true when prompt is provided, false otherwise).'),
        agentArgs: z.string().optional()
          .describe('Override the auto-generated CLI arguments. Rarely needed when using prompt.'),
        x: z.number().optional().describe('X position (auto-placed if omitted).'),
        y: z.number().optional().describe('Y position (auto-placed if omitted).'),
        placement: placementIntentSchema.optional().describe(
          'Semantic insertion strategy. Use near_node when delegating from a source node, inside_frame to place into a frame, or omit to append without moving existing nodes.',
        ),
      }),
      execute: async (input) => {
        const canvas = await loadCanvas(workspaceId);
        if (!canvas) return 'Error: workspace not found';

        const agentType = (input.agentType as string) ?? 'claude-code';
        const explicitCwd = (input.cwd as string | undefined) ?? '';
        const cwd = explicitCwd || (await readWorkspaceMeta(workspaceId)).rootFolder || '';
        const prompt = (input.prompt as string) ?? '';
        const agentArgs = (input.agentArgs as string) ?? '';
        const autoLaunch = input.autoLaunch ?? !!prompt;
        const title = (input.title as string) ?? CANVAS_NODE_DEFAULTS.agent.title;

        const { inlinePrompt, promptFile } = await prepareAgentNodePrompt(workspaceId, cwd, prompt);

        const nodeId = `node-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const def = CANVAS_NODE_DEFAULTS.agent;
        let pos: { x: number; y: number };
        try {
          pos = resolvePlacement(
            canvas.nodes,
            { width: def.width, height: def.height },
            { x: input.x as number | undefined, y: input.y as number | undefined },
            input.placement as PlacementIntent | undefined,
          );
        } catch (err) {
          return `Error: ${err instanceof Error ? err.message : String(err)}`;
        }

        const newNode: CanvasNode = {
          id: nodeId,
          type: 'agent',
          title,
          x: pos.x,
          y: pos.y,
          width: def.width,
          height: def.height,
          data: {
            sessionId: '',
            cwd,
            agentType,
            status: autoLaunch ? 'running' : 'idle',
            agentArgs,
            inlinePrompt,
            promptFile,
          },
          updatedAt: Date.now(),
        };

        const fresh = (await loadCanvas(workspaceId)) ?? canvas;
        fresh.nodes.push(newNode);
        await saveCanvas(workspaceId, fresh);
        broadcastUpdate(workspaceId, [nodeId]);

        return JSON.stringify({ ok: true, nodeId, agentType, title, autoLaunch });
      },
    },

    // ─── Follow-up input to an existing agent node ──────────────────

    canvas_send_to_agent: {
      name: 'canvas_send_to_agent',
      defer_loading: true,
      description:
        'Send a follow-up prompt to an existing, RUNNING agent node (Claude Code / Codex). ' +
        'Writes the text directly to the agent\'s PTY as if the user typed it, and auto-appends Enter ' +
        '(a carriage return) so the agent receives and executes it immediately — you do NOT need to ' +
        'call this twice or send a separate newline. ' +
        'Use this for any interaction AFTER the initial launch: follow-up questions, corrections, ' +
        'redirections, approvals, etc. ' +
        'For the FIRST launch of a brand-new agent, use `canvas_create_agent_node` instead. ' +
        'Requirements: the target node must be `type="agent"`, `status="running"`, and its backing PTY ' +
        'session must still be alive (the agent node must be open in the canvas UI — closing the node ' +
        'tears down the PTY).',
      inputSchema: z.object({
        nodeId: z.string().describe('The agent node ID to send the prompt to.'),
        input: z.string().describe(
          'The text to send. Enter is appended automatically, so provide exactly what you want the ' +
          'agent to receive as one submission — no trailing newline needed.',
        ),
      }),
      execute: async (input) => {
        const nodeId = input.nodeId as string;
        const text = (input.input as string) ?? '';

        const result = await sendInputToAgentNode({
          workspaceId,
          nodeId,
          input: text,
        });

        if (!result.ok) {
          // Preserve the original tool's helpful guidance per error code,
          // so the agent gets the same hints it used to.
          switch (result.code) {
            case 'workspace_not_found':
              return 'Error: workspace not found';
            case 'node_not_found':
              return `Error: node not found: ${nodeId}`;
            case 'wrong_node_type':
              return `Error: canvas_send_to_agent only works on agent nodes. ${result.error}. ` +
                'For terminal nodes use the MCP `canvas_exec` tool; for file/frame nodes use `canvas_update_node`.';
            case 'not_running':
              return `Error: ${result.error}. ` +
                'The agent must have been launched (status="running") before you can send follow-up input. ' +
                'Create a new agent node with a prompt, or ask the user to launch this one.';
            case 'no_session':
              return `Error: ${result.error}. ` +
                'The agent node must be open in the canvas UI — closing or collapsing the node tears ' +
                'down its PTY. Ask the user to reopen the node, or relaunch the agent.';
            case 'write_failed':
              return `Error: ${result.error}.`;
          }
        }

        return JSON.stringify({
          ok: true,
          nodeId: result.nodeId,
          bytesSent: result.bytesSent,
        });
      },
    },
  };
}

export interface WorkspaceDelegationRequest {
  workspaceId: string;
  task: string;
  sessionId?: string;
  wait?: boolean;
}

export interface WorkspaceDelegationResult {
  ok: boolean;
  dispatched?: boolean;
  nodeId: string;
  workspaceId: string;
  sessionId: string;
  reused: boolean;
  summary?: string;
  error?: string;
}

type WorkspaceDelegationRunner = (req: WorkspaceDelegationRequest) => Promise<WorkspaceDelegationResult>;

let delegationRunner: WorkspaceDelegationRunner | null = null;

export function setWorkspaceDelegationRunner(runner: WorkspaceDelegationRunner | null): void {
  delegationRunner = runner;
}

/**
 * Super Agent delegation tool for Desktop Global Chat.
 * Matches the `delegate_to_workspace` schema rendered by DelegationCards.tsx
 * so Desktop Global Chat and Web/H5 Global Chat share the same delegation UX.
 */
export function createDelegationTools(): Record<string, CanvasTool> {
  return {
    delegate_to_workspace: {
      name: 'delegate_to_workspace',
      description:
        'Delegate a multi-step workspace task (running tests, editing code, investigating files, organizing a canvas) ' +
        'to a dedicated Worker Agent session on a local or remote-VPS-bound workspace. ' +
        'Reuses the same worker session for follow-ups. By default (wait=false), dispatches asynchronously in the ' +
        'background so you can reply immediately and the user can jump into the worker session from the card; ' +
        'pass wait=true only when you must block and synthesize the worker reply here.',
      inputSchema: z.object({
        workspaceId: z.string().min(1).describe('Target workspace ID (resolve with workspace_list if unsure).'),
        task: z.string().min(1).describe('Clear, self-contained task instruction for the Worker Agent.'),
        sessionId: z.string().optional().describe('Optional explicit worker session ID to continue.'),
        wait: z
          .boolean()
          .optional()
          .describe('Wait for worker completion and return its reply (default false: background dispatch).'),
      }),
      execute: async (input) => {
        if (!delegationRunner) {
          return JSON.stringify({
            ok: false,
            nodeId: 'local',
            workspaceId: String(input.workspaceId ?? ''),
            sessionId: '',
            reused: false,
            error: 'Workspace delegation runner is not initialized.',
          });
        }
        const workspaceId = typeof input.workspaceId === 'string' ? input.workspaceId.trim() : '';
        const task = typeof input.task === 'string' ? input.task.trim() : '';
        if (!workspaceId || !task) {
          return JSON.stringify({
            ok: false,
            nodeId: 'local',
            workspaceId,
            sessionId: '',
            reused: false,
            error: 'workspaceId and task are required.',
          });
        }
        const result = await delegationRunner({
          workspaceId,
          task,
          ...(typeof input.sessionId === 'string' && input.sessionId.trim()
            ? { sessionId: input.sessionId.trim() }
            : {}),
          wait: input.wait === true,
        });
        return JSON.stringify(result);
      },
    },
  };
}
