import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import {
  WORKER_AGENT_TYPES,
  WORKER_INLINE_PROMPT_THRESHOLD,
  buildWorkerDispatchIds,
  planWorkerLaunchCommand,
  type WorkerAgentType,
  type WorkerDispatchResult,
} from '@pulse-coder/canvas-agent-tools';
import { z } from 'zod';
import { hasSession, spawnBackendSession, writeToSession } from '../../../terminal/pty-manager';
import { getSessionScrollback } from '../../../terminal/session-output';
import { writeWorkerPromptFile } from '../../../terminal/session-subscribers';
import { readWorkspaceMeta } from '../../workspace/workspace-meta';
import type { CanvasTool } from '../types';
import { trackLocalWorkerLifecycle } from './monitor';

export function createWorkerTools(workspaceId: string): Record<string, CanvasTool> {
  return {
    worker_dispatch: {
      name: 'worker_dispatch',
      defer_loading: true,
      description:
        'Asynchronously dispatch a coding worker agent (Claude Code or Codex) in a persistent backend PTY without creating a canvas node. ' +
        'Returns immediately with dispatchId, ptySessionId, and cliSessionId/codexSessionMarker so the user can open an interactive terminal from chat.',
      inputSchema: z.object({
        agentType: z
          .enum(WORKER_AGENT_TYPES)
          .default('claude-code')
          .describe('Worker CLI: "claude-code" or "codex".'),
        title: z.string().min(1).describe('Short task title for the chat worker card.'),
        prompt: z.string().min(1).describe('Initial task instructions and context for the worker.'),
        cwd: z
          .string()
          .optional()
          .describe(
            'Optional working directory override. Defaults to the workspace root folder or home.',
          ),
        dangerousMode: z
          .boolean()
          .optional()
          .describe('Only set true if the user explicitly asked to bypass CLI permission prompts.'),
        agentArgs: z.string().optional().describe('Optional extra CLI flags.'),
      }),
      execute: async (input) => {
        const agentType = (input.agentType as WorkerAgentType | undefined) ?? 'claude-code';
        const title = String(input.title ?? '').trim() || `${agentType} task`;
        const prompt = String(input.prompt ?? '').trim();
        if (!prompt) return JSON.stringify({ ok: false, error: 'prompt is required' });

        const explicitCwd = typeof input.cwd === 'string' ? input.cwd.trim() : '';
        if (explicitCwd && !existsSync(explicitCwd)) {
          return JSON.stringify({
            ok: false,
            error: `Working directory does not exist: ${explicitCwd}`,
          });
        }
        const wsRoot = workspaceId ? (await readWorkspaceMeta(workspaceId)).rootFolder : '';
        const cwd = explicitCwd || (wsRoot && existsSync(wsRoot) ? wsRoot : homedir());
        const ids = buildWorkerDispatchIds(agentType);

        let promptFile: string | undefined;
        let inlinePrompt: string | undefined = prompt;
        if (prompt.length > WORKER_INLINE_PROMPT_THRESHOLD) {
          promptFile = await writeWorkerPromptFile(ids.dispatchId, prompt);
          inlinePrompt = undefined;
        }

        const plan = planWorkerLaunchCommand({
          agentType,
          prompt: inlinePrompt,
          promptFile,
          cliSessionId: ids.cliSessionId,
          codexSessionMarker: ids.codexSessionMarker,
          dangerousMode: Boolean(input.dangerousMode),
          agentArgs: typeof input.agentArgs === 'string' ? input.agentArgs : undefined,
        });
        if ('error' in plan) {
          return JSON.stringify({
            ok: false,
            error: `Failed to plan launch command: ${plan.error}`,
          });
        }

        const spawnRes = await spawnBackendSession({
          id: ids.ptySessionId,
          workspaceId: workspaceId || undefined,
          cwd,
          cols: 120,
          rows: 32,
          env: workspaceId ? { PULSE_CANVAS_WORKSPACE_ID: workspaceId } : undefined,
        });
        if (!spawnRes.ok) {
          return JSON.stringify({ ok: false, error: spawnRes.error });
        }

        const wrote = writeToSession(ids.ptySessionId, plan.commandLine);
        if (!wrote) {
          return JSON.stringify({
            ok: false,
            error: `PTY spawned (${ids.ptySessionId}) but failed to write launch command`,
          });
        }
        trackLocalWorkerLifecycle({
          dispatchId: ids.dispatchId,
          ptySessionId: ids.ptySessionId,
          agentType,
          title,
          workspaceId,
        });

        const result: WorkerDispatchResult = {
          ok: true,
          dispatchId: ids.dispatchId,
          ptySessionId: ids.ptySessionId,
          agentType,
          title,
          cwd,
          ...(ids.cliSessionId ? { cliSessionId: ids.cliSessionId } : {}),
          ...(ids.codexSessionMarker ? { codexSessionMarker: ids.codexSessionMarker } : {}),
          ...(workspaceId ? { workspaceId } : {}),
        };
        return JSON.stringify(result);
      },
    },

    worker_send: {
      name: 'worker_send',
      defer_loading: true,
      description:
        'Send a follow-up prompt or input line to a running worker PTY session created by worker_dispatch. Auto-appends Enter.',
      inputSchema: z.object({
        ptySessionId: z.string().min(1).describe('The ptySessionId returned by worker_dispatch.'),
        input: z.string().min(1).describe('Text to send to the worker PTY.'),
      }),
      execute: async (input) => {
        const ptySessionId = String(input.ptySessionId ?? '').trim();
        const text = String(input.input ?? '');
        if (!ptySessionId) return JSON.stringify({ ok: false, error: 'ptySessionId is required' });
        if (!writeToSession(ptySessionId, `${text}\r`)) {
          return JSON.stringify({
            ok: false,
            error: `Worker PTY session is not running: ${ptySessionId}`,
          });
        }
        return JSON.stringify({ ok: true, ptySessionId, sent: true });
      },
    },

    worker_read_output: {
      name: 'worker_read_output',
      defer_loading: true,
      description:
        'Read recent terminal output from a worker PTY session to inspect progress or summarize results.',
      inputSchema: z.object({
        ptySessionId: z.string().min(1).describe('The ptySessionId returned by worker_dispatch.'),
        maxChars: z
          .number()
          .int()
          .min(200)
          .max(24000)
          .optional()
          .describe('Maximum trailing characters to return (default 6000).'),
      }),
      execute: async (input) => {
        const ptySessionId = String(input.ptySessionId ?? '').trim();
        const maxChars = typeof input.maxChars === 'number' ? input.maxChars : 6000;
        const alive = hasSession(ptySessionId);
        const snap = getSessionScrollback(ptySessionId, maxChars);
        if (!snap.ok) {
          return JSON.stringify({
            ok: false,
            alive,
            ptySessionId,
            error: snap.error ?? `Worker PTY session not found: ${ptySessionId}`,
          });
        }
        return JSON.stringify({
          ok: true,
          alive,
          ptySessionId,
          output: snap.text ?? '',
        });
      },
    },
  };
}
