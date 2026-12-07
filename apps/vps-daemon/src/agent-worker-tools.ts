import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  WORKER_AGENT_TYPES,
  WORKER_INLINE_PROMPT_THRESHOLD,
  buildWorkerDispatchIds,
  planWorkerLaunchCommand,
  stripAnsiControlChars,
  type WorkerAgentType,
  type WorkerDispatchResult,
} from '@pulse-coder/canvas-agent-tools';
import type { Tool } from 'pulse-coder-engine';
import { z } from 'zod';
import { resolveSpawnCwd, type PtyHub } from './pty-hub.js';
import { GLOBAL_CHAT_SCOPE_ID, type AuthPrincipal } from './shares.js';

export interface VpsWorkerToolsContext {
  ptyHub: PtyHub;
  workspaceId: string;
  workDir: string;
  principal?: AuthPrincipal;
  onDispatched?: (result: WorkerDispatchResult) => void;
}

export function createVpsWorkerTools(ctx: VpsWorkerToolsContext): Record<string, Tool> {
  const { ptyHub, workspaceId, workDir, principal } = ctx;
  const effectiveWorkspaceId =
    workspaceId && workspaceId !== GLOBAL_CHAT_SCOPE_ID ? workspaceId : undefined;

  return {
    worker_dispatch: {
      name: 'worker_dispatch',
      defer_loading: true,
      description:
        'Asynchronously dispatch a coding worker agent (Claude Code or Codex) in a persistent backend PTY without creating a canvas node. ' +
        'Returns immediately with dispatchId, ptySessionId, and cliSessionId/codexSessionMarker so the user can open an interactive terminal from chat at any time.',
      inputSchema: z.object({
        agentType: z
          .enum(WORKER_AGENT_TYPES)
          .default('claude-code')
          .describe('Worker CLI to launch: "claude-code" or "codex".'),
        title: z.string().min(1).describe('Short task title shown on the chat worker card.'),
        prompt: z.string().min(1).describe('Initial task instructions and context for the worker.'),
        cwd: z
          .string()
          .optional()
          .describe(
            'Optional working directory override. Defaults to the current workspace directory.',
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
        if (!prompt) {
          return JSON.stringify({ ok: false, error: 'prompt is required' });
        }

        const explicitCwd = typeof input.cwd === 'string' ? input.cwd.trim() : '';
        if (explicitCwd && !existsSync(explicitCwd)) {
          return JSON.stringify({
            ok: false,
            error: `Working directory does not exist: ${explicitCwd}`,
          });
        }
        const cwd = resolveSpawnCwd([explicitCwd || undefined], workDir);
        const ids = buildWorkerDispatchIds(agentType);

        let promptFile: string | undefined;
        let inlinePrompt: string | undefined = prompt;
        if (prompt.length > WORKER_INLINE_PROMPT_THRESHOLD) {
          const targetFile = join(tmpdir(), `pulse-worker-${ids.dispatchId}.md`);
          await writeFile(targetFile, prompt, 'utf-8');
          promptFile = targetFile;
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

        const spawnRes = await ptyHub.spawnOrReuse(
          {
            id: ids.ptySessionId,
            workspaceId: effectiveWorkspaceId,
            cwd,
            env: effectiveWorkspaceId
              ? { PULSE_CANVAS_WORKSPACE_ID: effectiveWorkspaceId }
              : undefined,
          },
          principal ?? { kind: 'admin' },
        );
        if (!spawnRes.ok) {
          return JSON.stringify({ ok: false, error: spawnRes.error });
        }

        const wrote = ptyHub.write(ids.ptySessionId, plan.commandLine);
        if (!wrote) {
          return JSON.stringify({
            ok: false,
            error: `PTY spawned (${ids.ptySessionId}) but failed to write launch command`,
          });
        }

        const result: WorkerDispatchResult = {
          ok: true,
          dispatchId: ids.dispatchId,
          ptySessionId: ids.ptySessionId,
          agentType,
          title,
          cwd,
          ...(ids.cliSessionId ? { cliSessionId: ids.cliSessionId } : {}),
          ...(ids.codexSessionMarker ? { codexSessionMarker: ids.codexSessionMarker } : {}),
          ...(effectiveWorkspaceId ? { workspaceId: effectiveWorkspaceId } : {}),
        };
        ctx.onDispatched?.(result);
        return JSON.stringify(result);
      },
    },

    worker_send: {
      name: 'worker_send',
      defer_loading: true,
      description:
        'Send a follow-up prompt or input line to a running worker PTY session created by worker_dispatch. Automatically appends Enter (\\r).',
      inputSchema: z.object({
        ptySessionId: z.string().min(1).describe('The ptySessionId returned by worker_dispatch.'),
        input: z.string().min(1).describe('Text to send to the worker PTY.'),
      }),
      execute: async (input) => {
        const ptySessionId = String(input.ptySessionId ?? '').trim();
        const text = String(input.input ?? '');
        if (!ptySessionId) {
          return JSON.stringify({ ok: false, error: 'ptySessionId is required' });
        }
        const ok = ptyHub.write(ptySessionId, `${text}\r`);
        if (!ok) {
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
        'Read recent terminal output from a running worker PTY session to inspect progress or summarize results.',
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
        const raw = ptyHub.getScrollback(ptySessionId, maxChars * 2);
        if (raw === null) {
          return JSON.stringify({
            ok: false,
            alive: false,
            ptySessionId,
            error: `Worker PTY session is not active: ${ptySessionId}`,
          });
        }
        const cleaned = stripAnsiControlChars(raw).slice(-maxChars).trim();
        return JSON.stringify({
          ok: true,
          alive: true,
          ptySessionId,
          output: cleaned,
        });
      },
    },
  };
}
