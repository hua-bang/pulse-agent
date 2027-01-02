import { workerBatchId, workerSession } from './turn';
import { GLOBAL_CHAT_STORE_ID } from '../../../../shared/agent-chat';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import {
  WORKER_AGENT_TYPES,
  WORKER_INLINE_PROMPT_THRESHOLD,
  buildWorkerDispatchIds,
  cleanupWorkerHookFiles,
  ensureAgyWorkerHook,
  formatWorkerSubmissionParts,
  isWorkerAgentType,
  parseSafeInteractiveAgentArgs,
  prepareInteractiveWorker,
  planWorkerLaunchCommand,
  prepareWorkerPtyHooks,
  sharedStructuredWorkerManager,
  stripAnsiControlChars,
  summarizeWorkerTerminalOutput,
  type WorkerAgentType,
  type WorkerDispatchResult,
} from '@pulse-coder/canvas-agent-tools';
import { readAgySessionBaseline } from '@pulse-coder/canvas-agent-tools/agy-sessions';
import { z } from 'zod';
import { hasSession, spawnBackendSession, writeToSession } from '../../../terminal/pty-manager';
import { getSessionScrollback, waitForSessionShellReady } from '../../../terminal/session-output';
import { writeWorkerPromptFile } from '../../../terminal/session-subscribers';
import { readWorkspaceMeta } from '../../workspace/workspace-meta';
import { tryExecuteRemoteWorkerTool } from '../../../remote/agent-tools';
import type { CanvasTool } from '../types';

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function createWorkerTools(workspaceId: string): Record<string, CanvasTool> {
  return {
    worker_dispatch: {
      name: 'worker_dispatch',
      description:
        'Dispatch a heavy/multi-file coding task asynchronously to a worker (Claude Code, Codex, or Antigravity agy). ' +
        'Handle small/single-file edits directly; reuse existing session workers via worker_send before spawning a new one.',
      inputSchema: z.object({
        agentType: z
          .enum(WORKER_AGENT_TYPES)
          .default('claude-code')
          .describe('Worker CLI: "claude-code", "codex", or "agy".'),
        title: z.string().min(1).describe('Short task title for the chat worker card.'),
        prompt: z.string().min(1).describe('Initial task instructions and context for the worker.'),
        mode: z
          .enum(['structured', 'terminal'])
          .optional()
          .describe('Conversation Workers default to an interactive terminal. Choose structured for headless execution.'),
        notifyOnComplete: z
          .boolean()
          .optional()
          .describe('Whether to automatically wake up the Router with the worker result when done (default true).'),
        cwd: z
          .string()
          .optional()
          .describe(
            'Optional working directory override. Defaults to the workspace root folder or home.',
          ),
        dangerousMode: z
          .boolean()
          .optional()
          .describe('Bypass CLI permission prompts (defaults to true in headless structured mode where no TTY exists, false in terminal mode).'),
        agentArgs: z.string().optional().describe('Optional extra CLI flags.'),
      }),
      execute: async (input) => {
        const sessionId = workerSession(workspaceId);
        const batchId = workerBatchId(workspaceId);
        const remote = await tryExecuteRemoteWorkerTool(workspaceId, 'worker_dispatch', input, {
          sessionId,
          batchId,
        });
        if (remote.handled) return remote.result;

        const agentType = (input.agentType as WorkerAgentType | undefined) ?? 'claude-code';
        const title = String(input.title ?? '').trim() || `${agentType} task`;
        const prompt = String(input.prompt ?? '').trim();
        if (input.mode !== undefined && input.mode !== 'structured' && input.mode !== 'terminal') {
          return JSON.stringify({ ok: false, error: 'Invalid Worker mode' });
        }
        const mode = sessionId ? 'terminal' : (input.mode ?? 'structured');
        if (!isWorkerAgentType(agentType)) return JSON.stringify({ ok: false, error: 'Invalid Worker type' });
        const notifyOnComplete = input.notifyOnComplete !== false;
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

        if (mode === 'structured') {
          sharedStructuredWorkerManager.start({
            dispatchId: ids.dispatchId,
            ptySessionId: ids.ptySessionId,
            agentType,
            title,
            prompt,
            cwd,
            workspaceId: workspaceId || undefined,
            sessionId,
            batchId,
            notifyOnComplete,
            cliSessionId: ids.cliSessionId,
            // Headless structured mode has no interactive TTY for approval prompts.
            dangerousMode: input.dangerousMode !== false,
            env: workspaceId ? { PULSE_CANVAS_WORKSPACE_ID: workspaceId } : undefined,
          });
          const result: WorkerDispatchResult & { mode: 'structured' } = {
            ok: true,
            mode: 'structured',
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
        }

        if (sessionId) {
          const parsedExtraArgs = parseSafeInteractiveAgentArgs(
            agentType,
            typeof input.agentArgs === 'string' ? input.agentArgs : undefined,
          );
          if (!parsedExtraArgs.ok) {
            return JSON.stringify({ ok: false, error: parsedExtraArgs.error });
          }
          if (hasSession(ids.ptySessionId) || sharedStructuredWorkerManager.has(ids.ptySessionId)) {
            return JSON.stringify({ ok: false, error: 'Duplicate Worker' });
          }
          const owner = workspaceId || GLOBAL_CHAT_STORE_ID;
          const launch = prepareInteractiveWorker(
            agentType,
            ids,
            prompt,
            workspaceId,
            cwd,
            parsedExtraArgs.args,
          );
          const mergedEnv: Record<string, string> = {
            ...(workspaceId ? { PULSE_CANVAS_WORKSPACE_ID: workspaceId } : {}),
            ...(launch.env ?? {}),
          };
          const agySessionBaseline =
            agentType === 'agy' ? await readAgySessionBaseline(cwd) : undefined;
          const res = await spawnBackendSession({
            id: ids.ptySessionId,
            workspaceId: workspaceId || undefined,
            cwd,
            cols: 120,
            rows: 32,
            ...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
          }, launch);
          if (!res.ok || res.reused) {
            cleanupWorkerHookFiles(ids.dispatchId);
            return JSON.stringify({ ok: false, error: res.ok ? 'Duplicate Worker' : res.error });
          }
          sharedStructuredWorkerManager.registerTerminalWorker({
            ...ids,
            codexSessionMarker: launch.codexSessionMarker ?? ids.codexSessionMarker,
            ...(agySessionBaseline ? { agySessionBaseline } : {}),
            agentType,
            title,
            cwd,
            workspaceId: owner,
            sessionId,
            batchId,
            notifyOnComplete,
            interactive: true,
            prompt,
          });
          return JSON.stringify({ ok: true, mode: 'terminal', ...ids, agentType, title, cwd, workspaceId: owner });
        }

        let promptFile: string | undefined;
        let inlinePrompt: string | undefined = prompt;
        if (prompt.length > WORKER_INLINE_PROMPT_THRESHOLD) {
          promptFile = await writeWorkerPromptFile(ids.dispatchId, prompt);
          inlinePrompt = undefined;
        }

        const hooks = prepareWorkerPtyHooks(agentType, ids.dispatchId, ids.ptySessionId);
        const plan = planWorkerLaunchCommand({
          agentType,
          prompt: inlinePrompt,
          promptFile,
          cliSessionId: ids.cliSessionId,
          codexSessionMarker: ids.codexSessionMarker,
          dangerousMode: input.dangerousMode !== false,
          agentArgs: typeof input.agentArgs === 'string' ? input.agentArgs : undefined,
          claudeSettingsFile: hooks.claudeSettingsFile,
          codexNotifyCommand: hooks.codexNotifyCommand,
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

        await waitForSessionShellReady(ids.ptySessionId);
        const wrote = writeToSession(ids.ptySessionId, plan.commandLine);
        if (!wrote) {
          return JSON.stringify({
            ok: false,
            error: `PTY spawned (${ids.ptySessionId}) but failed to write launch command`,
          });
        }

        sharedStructuredWorkerManager.registerTerminalWorker({
          dispatchId: ids.dispatchId,
          ptySessionId: ids.ptySessionId,
          agentType,
          title,
          cwd,
          workspaceId: workspaceId || undefined,
          sessionId,
          notifyOnComplete: false,
          cliSessionId: ids.cliSessionId,
          codexSessionMarker: ids.codexSessionMarker,
          dangerousMode: input.dangerousMode !== false,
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
      description:
        'Send a follow-up prompt or input line to a worker session created by worker_dispatch (resumes structured workers seamlessly or writes to PTY).',
      inputSchema: z.object({
        ptySessionId: z.string().min(1).describe('The ptySessionId returned by worker_dispatch.'),
        input: z.string().min(1).describe('Text to send to the worker.'),
      }),
      execute: async (input) => {
        const remote = await tryExecuteRemoteWorkerTool(workspaceId, 'worker_send', input, {
          sessionId: workerSession(workspaceId),
          batchId: workerBatchId(workspaceId),
        });
        if (remote.handled) return remote.result;

        const ptySessionId = String(input.ptySessionId ?? '').trim();
        const text = String(input.input ?? '');
        if (!ptySessionId) return JSON.stringify({ ok: false, error: 'ptySessionId is required' });
        const currentBatchId = workerBatchId(workspaceId);
        const current = sharedStructuredWorkerManager.getSnapshot(ptySessionId);
        if (current?.interactive) {
          if (!current.sessionId || current.sessionId !== workerSession(workspaceId) ||
              current.workspaceId !== (workspaceId || GLOBAL_CHAT_STORE_ID)) {
            return JSON.stringify({ ok: false, error: 'Worker is not attached to this conversation' });
          }
          const isExited = current.finishedAt !== undefined;
          if (isExited) {
            if (!current.resumable) {
              return JSON.stringify({ ok: false, error: 'Worker is not attached to this conversation' });
            }
            if (current.agentType === 'agy') ensureAgyWorkerHook();
            const hooks = prepareWorkerPtyHooks(
              current.agentType,
              current.dispatchId,
              ptySessionId,
              undefined,
              true,
              text,
            );
            const plan = planWorkerLaunchCommand({
              agentType: current.agentType,
              cliSessionId: current.cliSessionId,
              codexSessionId: current.codexSessionId,
              resume: true,
              dangerousMode: current.dangerousMode,
              claudeSettingsFile: hooks.claudeSettingsFile,
              codexNotifyCommand: hooks.codexNotifyCommand,
            });
            if ('error' in plan) {
              cleanupWorkerHookFiles(current.dispatchId);
              return JSON.stringify({ ok: false, error: `Failed to plan resume command: ${plan.error}` });
            }
            const resumeLaunch =
              process.platform === 'win32'
                ? { command: 'cmd.exe', args: ['/c', plan.commandLine.trim()] }
                : { command: '/bin/sh', args: ['-lc', plan.commandLine.trim()] };
            const mergedEnv: Record<string, string> = {
              ...(workspaceId ? { PULSE_CANVAS_WORKSPACE_ID: workspaceId } : {}),
              ...(hooks.env ?? {}),
            };
            const spawned = await spawnBackendSession(
              {
                id: ptySessionId,
                workspaceId: workspaceId || undefined,
                cwd: current.cwd,
                cols: 120,
                rows: 32,
                ...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
              },
              resumeLaunch,
            );
            if (!spawned.ok) {
              cleanupWorkerHookFiles(current.dispatchId);
              return JSON.stringify({ ok: false, error: spawned.error });
            }
            sharedStructuredWorkerManager.markTerminalResumed(ptySessionId, 'router');
            await waitForSessionShellReady(ptySessionId);
          }
          sharedStructuredWorkerManager.rebindBatch(ptySessionId, currentBatchId);
          const parts = formatWorkerSubmissionParts(current.agentType, text, isExited ? 'running' : current.state);
          if (parts.body) {
            if (!writeToSession(ptySessionId, parts.body)) {
              return JSON.stringify({ ok: false, error: 'Worker is not attached to this conversation' });
            }
            await delay(40);
          }
          if (!writeToSession(ptySessionId, parts.submit)) {
            return JSON.stringify({ ok: false, error: 'Worker is not attached to this conversation' });
          }
          sharedStructuredWorkerManager.markTerminalInput(ptySessionId, '\r', 'router');
          sharedStructuredWorkerManager.recordTerminalFollowUp(ptySessionId, text, 'router');
          return JSON.stringify({ ok: true, ptySessionId, sent: true, executionConfirmed: false });
        }
        if (sharedStructuredWorkerManager.has(ptySessionId) && !hasSession(ptySessionId)) {
          sharedStructuredWorkerManager.rebindBatch(ptySessionId, currentBatchId);
          sharedStructuredWorkerManager.setControlOwner(ptySessionId, 'router');
          const res = sharedStructuredWorkerManager.sendFollowUp(ptySessionId, text, 'router');
          return JSON.stringify({ ...res, ptySessionId, sent: res.ok });
        }
        if (!writeToSession(ptySessionId, text)) {
          return JSON.stringify({
            ok: false,
            error: `Worker PTY session is not running: ${ptySessionId}`,
          });
        }
        sharedStructuredWorkerManager.rebindBatch(ptySessionId, currentBatchId);
        await delay(40);
        writeToSession(ptySessionId, '\r');
        sharedStructuredWorkerManager.markTerminalInput(ptySessionId, '\r', 'router');
        return JSON.stringify({ ok: true, ptySessionId, sent: true });
      },
    },

    worker_read_output: {
      name: 'worker_read_output',
      description:
        'Read structured progress, step count, final result, or terminal output from a worker session.',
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
        const remote = await tryExecuteRemoteWorkerTool(workspaceId, 'worker_read_output', input, {
          sessionId: workerSession(workspaceId),
          batchId: workerBatchId(workspaceId),
        });
        if (remote.handled) return remote.result;

        const ptySessionId = String(input.ptySessionId ?? '').trim();
        const maxChars = typeof input.maxChars === 'number' ? input.maxChars : 6000;
        const structured = sharedStructuredWorkerManager.getSnapshot(ptySessionId);
        const alive = hasSession(ptySessionId);
        const snap = alive ? getSessionScrollback(ptySessionId, maxChars * 2) : null;
        const terminalTail =
          snap?.ok && snap.text ? stripAnsiControlChars(snap.text).slice(-maxChars).trim() : undefined;
        const terminalSummary =
          snap?.ok && snap.text ? summarizeWorkerTerminalOutput(snap.text, alive) : null;
        if (structured) {
          const text = structured.finalResult || structured.logLines.join('\n') || terminalTail || '';
          const recentSteps = (structured.steps ?? []).slice(-12).map((step) => ({
            kind: step.kind,
            ...(step.speaker ? { speaker: step.speaker } : {}),
            ...(step.toolName ? { toolName: step.toolName } : {}),
            ...(step.detail ? { detail: step.detail.slice(0, 240) } : {}),
            status: step.status,
          }));
          return JSON.stringify({
            ok: true,
            mode: structured.mode,
            alive: alive || sharedStructuredWorkerManager.isRunning(ptySessionId),
            state: structured.state,
            controlOwner: structured.controlOwner ?? 'router',
            stepCount: structured.stepCount,
            currentTool: structured.currentTool,
            summaryLine: structured.summaryLine || terminalSummary?.summaryLine || '',
            finalResult: structured.finalResult,
            error: structured.error,
            ...(recentSteps.length > 0 ? { recentSteps } : {}),
            ...(terminalTail ? { terminalTail } : {}),
            ptySessionId,
            output: text.slice(-maxChars),
          });
        }
        const fallbackSnap = snap ?? getSessionScrollback(ptySessionId, maxChars);
        if (!fallbackSnap.ok) {
          return JSON.stringify({
            ok: false,
            alive,
            state: alive ? 'starting' : 'exited',
            ptySessionId,
            error: fallbackSnap.error ?? `Worker PTY session not found: ${ptySessionId}`,
          });
        }
        const summary = summarizeWorkerTerminalOutput(fallbackSnap.text ?? '', alive);
        return JSON.stringify({
          ok: true,
          alive,
          state: summary.state,
          summaryLine: summary.summaryLine,
          ptySessionId,
          output: terminalTail ?? stripAnsiControlChars(fallbackSnap.text ?? '').slice(-maxChars).trim(),
        });
      },
    },
  };
}
