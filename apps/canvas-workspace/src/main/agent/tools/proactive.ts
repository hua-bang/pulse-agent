import { z } from 'zod';
import { getDesktopProactiveService } from '../../proactive/runtime';
import type { ProactiveTriggerProbe } from '../../../shared/proactive';
import type { CanvasTool } from './types';

const probeSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('http'),
    url: z.string().url().describe('URL to probe with zero tokens (supports intranet URLs).'),
    method: z.enum(['GET', 'HEAD']).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    mode: z.enum(['on_change', 'on_error', 'match_regex']),
    matchRegex: z.string().optional(),
    timeoutMs: z.number().int().min(1000).max(30_000).optional(),
  }),
  z.object({
    kind: z.literal('command'),
    file: z.string().min(1).describe('Executable binary name or path (e.g. "gh", "git", "curl").'),
    args: z.array(z.string()).optional().describe('Argument array passed safely via execFile.'),
    cwd: z.string().optional(),
    mode: z.enum(['on_nonzero', 'on_change', 'match_regex']),
    matchRegex: z.string().optional(),
    timeoutMs: z.number().int().min(1000).max(30_000).optional(),
  }),
]);

export function createProactiveTools(workspaceId: string): Record<string, CanvasTool> {
  const defaultWs = workspaceId || '__global_chat__';

  const trigger_list: CanvasTool = {
    name: 'trigger_list',
    description: 'List all active and paused heartbeat probes and delayed follow-up triggers.',
    inputSchema: z.object({}),
    execute: async () => {
      const triggers = await getDesktopProactiveService().listTriggers();
      return JSON.stringify({ ok: true, triggers });
    },
  };

  const trigger_create_heartbeat: CanvasTool = {
    name: 'trigger_create_heartbeat',
    description:
      'Create a recurring zero-token Pull heartbeat probe (minimum 1 minute interval) using an HTTP or safe execFile command probe. Only wakes Pulse Agent when the condition fires.',
    inputSchema: z.object({
      title: z.string().min(1).describe('Short human-readable description of what is being watched.'),
      prompt: z.string().min(1).describe('Instructions for Pulse Agent when the probe fires.'),
      intervalMinutes: z.number().int().min(1).max(1440).default(10),
      cooldownMinutes: z.number().int().min(0).max(1440).optional(),
      workspaceId: z.string().optional(),
      probe: probeSchema,
    }),
    execute: async (input) => {
      const trigger = await getDesktopProactiveService().createTrigger({
        kind: 'heartbeat',
        title: String(input.title),
        prompt: String(input.prompt),
        intervalMinutes: Number(input.intervalMinutes ?? 10),
        cooldownMinutes: typeof input.cooldownMinutes === 'number' ? input.cooldownMinutes : undefined,
        workspaceId: typeof input.workspaceId === 'string' && input.workspaceId ? input.workspaceId : defaultWs,
        probe: input.probe as ProactiveTriggerProbe,
      });
      return JSON.stringify({ ok: true, trigger });
    },
  };

  const trigger_create_followup: CanvasTool = {
    name: 'trigger_create_followup',
    description:
      'Register a one-shot delayed or conditional follow-up check (e.g. re-check CI or a rollout in 5-40 minutes) that auto-completes once fired.',
    inputSchema: z.object({
      title: z.string().min(1),
      prompt: z.string().min(1),
      delayMinutes: z.number().int().min(1).max(10_080).default(15),
      workspaceId: z.string().optional(),
      probe: probeSchema.optional(),
    }),
    execute: async (input) => {
      const trigger = await getDesktopProactiveService().createTrigger({
        kind: 'followup',
        title: String(input.title),
        prompt: String(input.prompt),
        delayMinutes: Number(input.delayMinutes ?? 15),
        workspaceId: typeof input.workspaceId === 'string' && input.workspaceId ? input.workspaceId : defaultWs,
        probe: input.probe as ProactiveTriggerProbe | undefined,
      });
      return JSON.stringify({ ok: true, trigger });
    },
  };

  const trigger_cancel: CanvasTool = {
    name: 'trigger_cancel',
    description: 'Delete/cancel an existing heartbeat or follow-up trigger by ID.',
    inputSchema: z.object({ id: z.string().min(1) }),
    execute: async (input) => {
      const ok = await getDesktopProactiveService().deleteTrigger(String(input.id));
      return JSON.stringify({ ok });
    },
  };

  const inbox_list: CanvasTool = {
    name: 'inbox_list',
    description: 'List items in the Today inbox (pending approvals and recently handled items).',
    inputSchema: z.object({}),
    execute: async () => {
      const data = await getDesktopProactiveService().listInbox();
      return JSON.stringify({ ok: true, ...data });
    },
  };

  const inbox_add_item: CanvasTool = {
    name: 'inbox_add_item',
    description:
      'Add a concise card to the user Today inbox (bucket="needs-you" for approvals/decisions, or "handled" for completed background work).',
    inputSchema: z.object({
      title: z.string().min(1),
      summary: z.string().min(1),
      bucket: z.enum(['needs-you', 'handled']).default('needs-you'),
      source: z.enum(['heartbeat', 'followup', 'scheduled', 'webhook']).default('heartbeat'),
      sourceLabel: z.string().optional(),
      workspaceId: z.string().optional(),
      sessionId: z.string().optional(),
      actions: z
        .array(
          z.object({
            id: z.string().min(1),
            label: z.string().min(1),
            prompt: z.string().min(1),
            primary: z.boolean().optional(),
          }),
        )
        .optional(),
    }),
    execute: async (input) => {
      const item = await getDesktopProactiveService().addInboxItem({
        title: String(input.title),
        summary: String(input.summary),
        bucket: (input.bucket as 'needs-you' | 'handled') ?? 'needs-you',
        source: (input.source as 'heartbeat' | 'followup' | 'scheduled' | 'webhook') ?? 'heartbeat',
        sourceLabel: typeof input.sourceLabel === 'string' ? input.sourceLabel : undefined,
        workspaceId: typeof input.workspaceId === 'string' && input.workspaceId ? input.workspaceId : defaultWs,
        sessionId: typeof input.sessionId === 'string' ? input.sessionId : undefined,
        actions: Array.isArray(input.actions) ? input.actions : undefined,
      });
      return JSON.stringify({ ok: true, item });
    },
  };

  return {
    trigger_list,
    trigger_create_heartbeat,
    trigger_create_followup,
    trigger_cancel,
    inbox_list,
    inbox_add_item,
  };
}
