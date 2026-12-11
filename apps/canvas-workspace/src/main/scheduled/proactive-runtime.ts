import { ipcMain } from 'electron';
import { getCanvasAgentService } from '../agent/ipc';
import { chatToSubscribers, getConversationRuntimeService } from '../agent/conversation-runtime/conversation-ipc';
import { setAgentProactivePort } from '../agent/tools/proactive';
import { DesktopProactiveService } from './proactive-store';

let service: DesktopProactiveService | null = null;
let ipcRegistered = false;

export function getDesktopProactiveService(): DesktopProactiveService {
  if (!service) {
    service = new DesktopProactiveService({
      onWakeup: async ({ workspaceId, sessionId, prompt }) => {
        try {
          const agentService = await getCanvasAgentService();
          const scope =
            workspaceId && workspaceId !== '__global__' && workspaceId !== '__global_chat__'
              ? ({ kind: 'workspace' as const, workspaceId })
              : ({ kind: 'global' as const });
          let targetSessionId = sessionId;
          if (!targetSessionId) {
            const created = await agentService.newSessionForScope(scope);
            if (!created.ok) return { ok: false, error: created.error ?? 'Failed to create session' };
            targetSessionId = created.activeSessionId;
          }
          const runtime = getConversationRuntimeService(getCanvasAgentService);
          const result = await chatToSubscribers(runtime, scope, targetSessionId, prompt);
          if (!result.ok) return { ok: false, error: result.error ?? 'Proactive wakeup failed' };
          return { ok: true, sessionId: targetSessionId };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      },
    });
  }
  return service;
}

export function setupDesktopProactiveIpc(): void {
  const proactive = getDesktopProactiveService();
  setAgentProactivePort(proactive);
  proactive.start();
  if (ipcRegistered) return;
  ipcRegistered = true;

  ipcMain.handle('proactive:inbox-list', async () => {
    try {
      const data = await proactive.listInbox();
      return { ok: true, ...data };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle(
    'proactive:inbox-resolve',
    async (_event, payload: { id: string; actionId?: string; note?: string }) => {
      return proactive.resolveInboxItem(payload.id, {
        actionId: payload.actionId,
        note: payload.note,
      });
    },
  );

  ipcMain.handle('proactive:inbox-delete', async (_event, id: string) => {
    const ok = await proactive.deleteInboxItem(id);
    return { ok };
  });

  ipcMain.handle('proactive:triggers-list', async () => {
    try {
      const triggers = await proactive.listTriggers();
      return { ok: true, triggers };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('proactive:triggers-run', async (_event, id: string) => {
    return proactive.runTriggerNow(id);
  });

  ipcMain.handle(
    'proactive:triggers-patch',
    async (
      _event,
      payload: {
        id: string;
        patch: { enabled?: boolean; intervalMinutes?: number; title?: string; prompt?: string };
      },
    ) => {
      const trigger = await proactive.patchTrigger(payload.id, payload.patch);
      return trigger ? { ok: true, trigger } : { ok: false, error: 'Trigger not found' };
    },
  );

  ipcMain.handle('proactive:triggers-delete', async (_event, id: string) => {
    const ok = await proactive.deleteTrigger(id);
    return { ok };
  });
}
