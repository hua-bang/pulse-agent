import { openRemoteStorage } from '@pulse-coder/storage/remote';
import type { CanvasSaveData } from '../../../../../shared/canvas';
import type { CanvasWorkspaceApi } from '../../../../../shared/api/workspace-api';
import { readSavedWebWorkspaces } from '../webWorkspaceList';
import { H5_SELECT_WORKSPACE_EVENT, type H5WorkspaceSelection } from '../types';
import { h5Copy, isEnglishUi } from './h5Copy';

export type MobileApi = CanvasWorkspaceApi & {
  previewWorkspace?: (id: string) => Promise<CanvasSaveData | null>;
  requiresSignIn?: (id: string) => boolean;
};

export function createWorkspaceSwitch(
  api: MobileApi,
  host: HTMLElement,
  name: (id: string) => string,
  current: () => string,
  commit: (id: string, data: CanvasSaveData | null, restoring?: boolean) => void,
) {
  const panel = document.createElement('dialog');
  panel.className = 'pulse-h5-switch';
  const title = document.createElement('h3');
  title.setAttribute('role', 'status');
  const message = document.createElement('p');
  const retry = document.createElement('button');
  const back = document.createElement('button');
  panel.append(title, message, retry, back);
  host.append(panel);
  let sequence = 0;
  let pending = '';
  let publishing = false;
  let publication = Promise.resolve();

  function activate(id: string) {
    const detail: H5WorkspaceSelection = { id, confirmed: false };
    window.dispatchEvent(new CustomEvent(H5_SELECT_WORKSPACE_EVENT, { detail }));
    return detail.confirmed;
  }

  async function publish(ticket: number, id: string, data: CanvasSaveData | null, restoring: boolean) {
    if (ticket !== sequence || api.requiresSignIn?.(id)) {
      throw new Error(isEnglishUi() ? 'Target changed' : '目标已变化');
    }
    const previous = current();
    publishing = true;
    try {
      const saved = await api.store.save('__workspaces__', { activeId: id });
      if (!saved.ok) throw new Error(saved.error);
      const selected = ticket === sequence && activate(id);
      if (!selected || ticket !== sequence) {
        if (previous && previous !== id) {
          await api.store.save('__workspaces__', { activeId: previous });
          if (selected) activate(previous);
        }
        throw new Error(isEnglishUi() ? 'Workspace not activated' : '工作区未激活');
      }
      if (restoring) commit(id, data, true);
      else commit(id, data);
      close();
    } finally {
      publishing = false;
    }
  }

  async function checkRemote(id: string) {
    const saved = () => readSavedWebWorkspaces().find((entry) => entry.workspaceId === id);
    const destination = saved();
    if (!destination) throw new Error(isEnglishUi() ? 'Workspace connection removed' : '工作区连接已移除');
    const { endpoint, token } = destination;
    const storage = await openRemoteStorage({ endpoint, token, timeoutMs: 5000 });
    try {
      await storage.canvas.read(id);
      const latest = saved();
      if (latest?.endpoint !== endpoint || latest.token !== token || !api.requiresSignIn?.(id)) {
        throw new Error(isEnglishUi() ? 'Workspace connection changed' : '工作区连接已更改');
      }
    } finally {
      await storage.close();
    }
  }

  function forWrite(): CanvasWorkspaceApi {
    const ticket = sequence;
    const owner = current();
    const valid = (id = owner) => Boolean(owner) && id === owner && current() === owner
      && ticket === sequence && !pending && !publishing && navigator.onLine !== false;
    const denied = {
      ok: false as const,
      error: isEnglishUi()
        ? 'Connection or workspace changed; please reload and try again'
        : '连接或工作区已变化，请重新加载后再试',
    };
    return {
      ...api,
      store: {
        ...api.store,
        load: async (id) => {
          if (!valid(id)) return denied;
          const result = await api.store.load(id).catch(() => denied);
          return valid(id) ? result : denied;
        },
        save: async (id, data) => valid(id) ? api.store.save(id, data) : denied,
      },
      file: {
        ...api.file,
        write: async (...args) => valid() ? api.file.write(...args) : denied,
        saveImage: async (id, ...args) => valid(id) ? api.file.saveImage(id, ...args) : denied,
      },
    };
  }

  function close() {
    sequence++;
    pending = '';
    panel.removeAttribute('aria-busy');
    panel.close();
  }

  async function select(id: string, restoring = false) {
    const ticket = ++sequence;
    pending = id;
    const copy = h5Copy();
    retry.onclick = () => void select(id, restoring);
    retry.textContent = copy.reload;
    title.textContent = copy.loadingWorkspace(name(id));
    message.textContent = '';
    retry.hidden = true;
    back.textContent = copy.backTo(name(current()));
    panel.setAttribute('aria-busy', 'true');
    if (!panel.open) panel.showModal();
    try {
      if (api.requiresSignIn?.(id)) {
        await checkRemote(id);
        if (ticket !== sequence) return;
        const result = await api.store.save('__workspaces__', { activeId: id });
        if (!result.ok) throw new Error(result.error);
        return;
      }
      if (api.previewWorkspace) await api.previewWorkspace(id);
      if (ticket !== sequence) return;
      const loaded = await api.store.load(id);
      if (ticket !== sequence) return;
      if (!loaded.ok) throw new Error(loaded.error);
      const next = publication.then(() => publish(ticket, id, loaded.data ?? null, restoring));
      publication = next.catch(() => {});
      await next;
    } catch {
      if (ticket !== sequence) return;
      panel.removeAttribute('aria-busy');
      title.textContent = copy.loadWorkspaceFailed(name(id));
      message.textContent = copy.loadWorkspaceHint;
      retry.hidden = false;
      return;
    }
  }

  back.onclick = close;
  panel.oncancel = close;
  return { select, close, forWrite, busy: () => Boolean(pending) };
}
