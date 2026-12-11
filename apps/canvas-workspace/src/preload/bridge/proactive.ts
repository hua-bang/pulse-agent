import type { IpcRenderer } from 'electron';
import type { ProactiveApi } from '../../shared/proactive';

export const createProactiveApi = (ipcRenderer: IpcRenderer): ProactiveApi => ({
  listInbox: () => ipcRenderer.invoke('proactive:inbox-list'),
  resolveInbox: (id, payload) => ipcRenderer.invoke('proactive:inbox-resolve', { id, ...payload }),
  deleteInbox: (id) => ipcRenderer.invoke('proactive:inbox-delete', id),
  listTriggers: () => ipcRenderer.invoke('proactive:triggers-list'),
  runTrigger: (id) => ipcRenderer.invoke('proactive:triggers-run', id),
  patchTrigger: (id, patch) => ipcRenderer.invoke('proactive:triggers-patch', { id, patch }),
  deleteTrigger: (id) => ipcRenderer.invoke('proactive:triggers-delete', id),
});
