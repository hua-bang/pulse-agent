import type { IpcRenderer } from "electron";
import type { CanvasWorkspaceApi } from "../../shared/api/workspace-api";
import { subscribe } from "./ipc";

export const createPtyApi = (ipcRenderer: IpcRenderer): CanvasWorkspaceApi["pty"] => ({
  workerRuntime: true,
  submitWorkerInput: async (id, data, owner, kind, workspaceId) => {
    try {
      return await ipcRenderer.invoke('pty:submitWorker', id, data, owner, kind, workspaceId);
    } catch {
      return 'unknown';
    }
  },
  subscribe: (id, onData, onExit, workspaceId) => {
    const removeData = subscribe<string>(ipcRenderer, `pty:workerData:${id}`, onData);
    const removeExit = subscribe<number>(ipcRenderer, `pty:workerExit:${id}`, onExit);
    ipcRenderer.send('pty:attachWorker', id, workspaceId);
    return () => {
      removeData();
      removeExit();
      ipcRenderer.send('pty:detachWorker', id, workspaceId);
    };
  },

  spawn: (id, cols, rows, cwd, workspaceId, env) =>
    ipcRenderer.invoke("pty:spawn", { id, cols, rows, cwd, workspaceId, env }),

  write: (id, data) =>
    ipcRenderer.send("pty:write", { id, data }),

  resize: (id, cols, rows) =>
    ipcRenderer.send("pty:resize", { id, cols, rows }),

  kill: (id, leaseId, workspaceId) => ipcRenderer.send("pty:kill", { id, leaseId, workspaceId }),

  getCwd: (id, workspaceId) => ipcRenderer.invoke("pty:getCwd", { id, workspaceId }),

  publishSnapshot: (id, text) => ipcRenderer.send("pty:snapshot", { id, text }),

  getScrollback: (id, maxChars, workspaceId) => ipcRenderer.invoke("pty:getScrollback", { id, maxChars, workspaceId }),

  checkCommand: (command) => ipcRenderer.invoke("pty:checkCommand", { command }),

  onData: (id, callback) => subscribe<string>(ipcRenderer, `pty:data:${id}`, callback),

  onExit: (id, callback) => subscribe<number>(ipcRenderer, `pty:exit:${id}`, callback)
});
