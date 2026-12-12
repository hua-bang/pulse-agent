import type { IpcRenderer } from "electron";
import type { AgySessionsApi } from "../../shared/api/agy-sessions";
import type { CodexSessionsApi } from "../../shared/api/codex-sessions";

export const createCodexSessionsApi = (ipcRenderer: IpcRenderer): CodexSessionsApi => ({
  list: (payload) => ipcRenderer.invoke("codex-sessions:list", payload),
  findByMarker: (payload) => ipcRenderer.invoke("codex-sessions:find-by-marker", payload),
});

export const createAgySessionsApi = (ipcRenderer: IpcRenderer): AgySessionsApi => ({
  prepare: (payload) => ipcRenderer.invoke("agy-sessions:prepare", payload),
  findByToken: (payload) => ipcRenderer.invoke("agy-sessions:find-by-token", payload),
  detectNew: (payload) => ipcRenderer.invoke("agy-sessions:detect-new", payload),
});
