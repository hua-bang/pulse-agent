import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  WORKER_AGENT_TYPES,
  WORKER_INLINE_PROMPT_THRESHOLD,
  buildWorkerDispatchIds,
  cleanupWorkerHookFiles,
  ensureAgyWorkerHook,
  formatWorkerSubmissionParts,
  parseSafeInteractiveAgentArgs,
  prepareInteractiveWorker,
  isWorkerAgentType,
  planWorkerLaunchCommand,
  prepareWorkerPtyHooks,
  sharedStructuredWorkerManager,
  stripAnsiControlChars,
  summarizeWorkerTerminalOutput,
  type WorkerAgentType,
  type WorkerDispatchResult,
} from '@pulse-coder/canvas-agent-tools';
import type { Tool } from 'pulse-coder-engine';
import { z } from 'zod';
import { resolveSpawnCwd, type PtyHub } from './pty-hub.js';
import { GLOBAL_CHAT_SCOPE_ID, resolveStorageScopeId, type AuthPrincipal } from './shares.js';

export interface VpsWorkerToolsContext {
  ptyHub: PtyHub;
  interactiveWorkers?: boolean;
  workspaceId: string;
  sessionId?: string;
  batchId?: string;
  workDir: string;
  principal?: AuthPrincipal;
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForVpsShellReady(ptyHub: PtyHub, ptySessionId: string, timeoutMs = 240): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const raw = ptyHub.getScrollback(ptySessionId, 128);
    if (raw && raw.length > 0) return;
    await delay(30);
  }
}

export function createVpsWorkerTools(ctx: VpsWorkerToolsContext): Record<string, Tool> {
  const { ptyHub, workspaceId, sessionId, batchId, workDir, principal } = ctx;
  const effectiveWorkspaceId =
    workspaceId && workspaceId !== GLOBAL_CHAT_SCOPE_ID ? workspaceId : undefined;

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
          .describe('Worker CLI to launch: "claude-code", "codex", or "agy".'),
        title: z.string().min(1).describe('Short task title shown on the chat worker card.'),
        prompt: z.string().min(1).describe('Initial task instructions and context for the worker.'),
        mode: z
          .enum(['structured', 'terminal'])
          .optional()
          .describe(ctx.interactiveWorkers
            ? 'Default terminal: keep one live CLI for chat and terminal. Only request structured for explicit headless work.'
            : 'Execution mode: "structured" (default, headless JSON stream) or "terminal" (interactive PTY).'),
        notifyOnComplete: z
          .boolean()
          .optional()
          .describe('Whether to automatically wake up the Router with the worker result when done (default true).'),
        cwd: z
          .string()
          .optional()
          .describe(
            'Optional working directory override. Defaults to the current workspace directory.',
          ),
        dangerousMode: z
          .boolean()
          .optional()
          .describe('Bypass CLI permission prompts (defaults to true in headless structured mode where no TTY exists, false in terminal mode).'),
        agentArgs: z.string().optional().describe('Optional extra CLI flags.'),
      }),
      execute: async (input) => {
        const agentType = (input.agentType as WorkerAgentType | undefined) ?? 'claude-code';
        const title = String(input.title ?? '').trim() || `${agentType} task`;
        const prompt = String(input.prompt ?? '').trim();
        const mode = ctx.interactiveWorkers ? 'terminal' : (input.mode ?? 'structured');
        const notifyOnComplete = input.notifyOnComplete !== false;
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

        if (mode === 'structured') {
          sharedStructuredWorkerManager.start({
            dispatchId: ids.dispatchId,
            ptySessionId: ids.ptySessionId,
            agentType,
            title,
            prompt,
            cwd,
            workspaceId: effectiveWorkspaceId ?? GLOBAL_CHAT_SCOPE_ID,
            sessionId,
            batchId,
            notifyOnComplete,
            cliSessionId: ids.cliSessionId,
            // Headless structured mode has no interactive TTY for approval prompts.
            dangerousMode: input.dangerousMode !== false,
            env: effectiveWorkspaceId
              ? { PULSE_CANVAS_WORKSPACE_ID: effectiveWorkspaceId }
              : undefined,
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
            ...(effectiveWorkspaceId ? { workspaceId: effectiveWorkspaceId } : {}),
          };
          return JSON.stringify(result);
        }

        if (ctx.interactiveWorkers) {
          if (!isWorkerAgentType(agentType) || !sessionId || sharedStructuredWorkerManager.has(ids.ptySessionId)) {
            return JSON.stringify({ ok: false, error: 'Invalid or duplicate Worker identity' });
          }
          // Launch the CLI directly. A failed/finished CLI must never leave a bare shell
          // receiving later chat prompts. H5 uses the CLI's standard permission prompts.
          const parsedExtraArgs = parseSafeInteractiveAgentArgs(
            agentType,
            typeof input.agentArgs === 'string' ? input.agentArgs : undefined,
          );
          if (!parsedExtraArgs.ok) {
            return JSON.stringify({ ok: false, error: parsedExtraArgs.error });
          }
          const launch = prepareInteractiveWorker(
            agentType,
            ids,
            prompt,
            effectiveWorkspaceId,
            cwd,
            parsedExtraArgs.args,
          );
          const mergedEnv: Record<string, string> = {
            ...(effectiveWorkspaceId ? { PULSE_CANVAS_WORKSPACE_ID: effectiveWorkspaceId } : {}),
            ...(launch.env ?? {}),
          };
          const spawned = await ptyHub.spawnOrReuse({
            id: ids.ptySessionId,
            workspaceId: effectiveWorkspaceId,
            cwd,
            env: Object.keys(mergedEnv).length > 0 ? mergedEnv : undefined,
          }, principal, launch);
          if (!spawned.ok) {
            cleanupWorkerHookFiles(ids.dispatchId);
            return JSON.stringify({ ok: false, error: spawned.error });
          }
          sharedStructuredWorkerManager.registerTerminalWorker({
            dispatchId: ids.dispatchId,
            ptySessionId: ids.ptySessionId,
            agentType,
            title,
            cwd,
            workspaceId: effectiveWorkspaceId ?? GLOBAL_CHAT_SCOPE_ID,
            sessionId,
            batchId,
            notifyOnComplete,
            cliSessionId: ids.cliSessionId,
            codexSessionMarker: launch.codexSessionMarker ?? ids.codexSessionMarker,
            interactive: true,
            ownerScopeId: resolveStorageScopeId(principal ?? { kind: 'admin' }, workspaceId),
            prompt,
          });
          return JSON.stringify({
            ok: true, mode: 'terminal', dispatchId: ids.dispatchId, ptySessionId: ids.ptySessionId,
            cliSessionId: ids.cliSessionId, agentType, title, cwd, workspaceId: effectiveWorkspaceId,
          });
        }

        let promptFile: string | undefined;
        let inlinePrompt: string | undefined = prompt;
        if (prompt.length > WORKER_INLINE_PROMPT_THRESHOLD) {
          const targetFile = join(tmpdir(), `pulse-worker-${ids.dispatchId}.md`);
          await writeFile(targetFile, prompt, 'utf-8');
          promptFile = targetFile;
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

        await waitForVpsShellReady(ptyHub, ids.ptySessionId);
        const wrote = ptyHub.write(ids.ptySessionId, plan.commandLine, { origin: 'router' });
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
          workspaceId: effectiveWorkspaceId ?? GLOBAL_CHAT_SCOPE_ID,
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
          ...(effectiveWorkspaceId ? { workspaceId: effectiveWorkspaceId } : {}),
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
        const ptySessionId = String(input.ptySessionId ?? '').trim();
        const text = String(input.input ?? '');
        if (!ptySessionId) {
          return JSON.stringify({ ok: false, error: 'ptySessionId is required' });
        }
        const worker = sharedStructuredWorkerManager.getSnapshot(ptySessionId);
        if (worker?.interactive) {
          const scope = resolveStorageScopeId(principal ?? { kind: 'admin' }, workspaceId);
          if (worker.sessionId !== sessionId || worker.ownerScopeId !== scope) {
            return JSON.stringify({ ok: false, error: 'Worker is not attached to this conversation' });
          }
          const isExited =
            worker.finishedAt !== undefined || ptyHub.getScrollback(ptySessionId, 16) === null;
          if (isExited) {
            if (!worker.resumable) {
              return JSON.stringify({ ok: false, error: 'Worker is not attached to this conversation' });
            }
            if (worker.agentType === 'agy') ensureAgyWorkerHook();
            const hooks = prepareWorkerPtyHooks(
              worker.agentType,
              worker.dispatchId,
              ptySessionId,
              undefined,
              true,
              text,
            );
            const plan = planWorkerLaunchCommand({
              agentType: worker.agentType,
              cliSessionId: worker.cliSessionId,
              codexSessionId: worker.codexSessionId,
              resume: true,
              dangerousMode: worker.dangerousMode,
              claudeSettingsFile: hooks.claudeSettingsFile,
              codexNotifyCommand: hooks.codexNotifyCommand,
            });
            if ('error' in plan) {
              cleanupWorkerHookFiles(worker.dispatchId);
              return JSON.stringify({ ok: false, error: `Failed to plan resume command: ${plan.error}` });
            }
            const resumeLaunch =
              process.platform === 'win32'
                ? { command: 'cmd.exe', args: ['/c', plan.commandLine.trim()] }
                : { command: '/bin/sh', args: ['-lc', plan.commandLine.trim()] };
            const mergedEnv: Record<string, string> = {
              ...(effectiveWorkspaceId ? { PULSE_CANVAS_WORKSPACE_ID: effectiveWorkspaceId } : {}),
              ...(hooks.env ?? {}),
            };
            const spawned = await ptyHub.spawnOrReuse(
              {
                id: ptySessionId,
                workspaceId: effectiveWorkspaceId,
                cwd: worker.cwd || workDir,
                env: Object.keys(mergedEnv).length > 0 ? mergedEnv : undefined,
              },
              principal,
              resumeLaunch,
            );
            if (!spawned.ok) {
              cleanupWorkerHookFiles(worker.dispatchId);
              return JSON.stringify({ ok: false, error: spawned.error });
            }
            sharedStructuredWorkerManager.markTerminalResumed(ptySessionId, 'router');
            await waitForVpsShellReady(ptyHub, ptySessionId);
          }
          sharedStructuredWorkerManager.rebindBatch(ptySessionId, batchId);
          const parts = formatWorkerSubmissionParts(worker.agentType, text, isExited ? 'running' : worker.state);
          if (parts.body) {
            if (!ptyHub.write(ptySessionId, parts.body, { origin: 'router' })) {
              return JSON.stringify({ ok: false, error: 'Worker is not attached to this conversation' });
            }
            await delay(40);
          }
          if (!ptyHub.write(ptySessionId, parts.submit, { origin: 'router' })) {
            return JSON.stringify({ ok: false, error: 'Worker is not attached to this conversation' });
          }
          sharedStructuredWorkerManager.markTerminalInput(ptySessionId, '\r', 'router');
          sharedStructuredWorkerManager.recordTerminalFollowUp(ptySessionId, text, 'router');
          return JSON.stringify({ ok: true, ptySessionId, sent: true, executionConfirmed: false });
        }
        if (sharedStructuredWorkerManager.has(ptySessionId) && ptyHub.getScrollback(ptySessionId, 16) === null) {
          sharedStructuredWorkerManager.rebindBatch(ptySessionId, batchId);
          sharedStructuredWorkerManager.setControlOwner(ptySessionId, 'router');
          const res = sharedStructuredWorkerManager.sendFollowUp(ptySessionId, text, 'router');
          return JSON.stringify({ ...res, ptySessionId, sent: res.ok });
        }
        const ok = ptyHub.write(ptySessionId, text, { origin: 'router' });
        if (!ok) {
          return JSON.stringify({
            ok: false,
            error: `Worker PTY session is not running: ${ptySessionId}`,
          });
        }
        sharedStructuredWorkerManager.rebindBatch(ptySessionId, batchId);
        await delay(40);
        ptyHub.write(ptySessionId, '\r', { origin: 'router' });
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
        const ptySessionId = String(input.ptySessionId ?? '').trim();
        const maxChars = typeof input.maxChars === 'number' ? input.maxChars : 6000;
        const structured = sharedStructuredWorkerManager.getSnapshot(ptySessionId);
        if (structured?.interactive && (structured.sessionId !== sessionId ||
            structured.ownerScopeId !== resolveStorageScopeId(principal ?? { kind: 'admin' }, workspaceId))) {
          return JSON.stringify({ ok: false, error: 'Worker belongs to another conversation' });
        }
        const raw = ptyHub.getScrollback(ptySessionId, maxChars * 2);
        const terminalTail = raw !== null ? stripAnsiControlChars(raw).slice(-maxChars).trim() : undefined;
        const terminalSummary = raw !== null ? summarizeWorkerTerminalOutput(raw, true) : null;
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
            alive: raw !== null || sharedStructuredWorkerManager.isRunning(ptySessionId),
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
        if (raw === null) {
          return JSON.stringify({
            ok: false,
            alive: false,
            state: 'exited',
            ptySessionId,
            error: `Worker PTY session is not active: ${ptySessionId}`,
          });
        }
        const cleaned = terminalTail ?? '';
        const summary = summarizeWorkerTerminalOutput(raw, true);
        return JSON.stringify({
          ok: true,
          alive: true,
          state: summary.state,
          summaryLine: summary.summaryLine,
          ptySessionId,
          output: cleaned,
        });
      },
    },
  };
}
