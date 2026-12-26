import type { WebHostAuthSession } from '../types';

type Draft = { title: string; body?: string };

export function createReaderDrafts(session: WebHostAuthSession) {
  const memory = new Map<string, Draft | null>();
  const keyFor = (workspaceId: string, nodeId: string) => JSON.stringify([
    'pulse-h5-card-draft', session.endpoint, session.clientId, session.role, session.workspaceId, workspaceId, nodeId,
  ]);

  function read(workspaceId: string, nodeId: string) {
    const key = keyFor(workspaceId, nodeId);
    if (memory.has(key)) return memory.get(key);
    try {
      const value = JSON.parse(window.sessionStorage.getItem(key) ?? 'null');
      if (typeof value?.title === 'string' && (value.body === undefined || typeof value.body === 'string')) {
        const draft: Draft = { title: value.title, body: value.body };
        memory.set(key, draft);
        return draft;
      }
    } catch {
      return null;
    }
    return null;
  }

  function write(workspaceId: string, nodeId: string, draft: Draft) {
    const key = keyFor(workspaceId, nodeId);
    memory.set(key, draft);
    try {
      window.sessionStorage.setItem(key, JSON.stringify(draft));
      return true;
    } catch {
      try {
        window.sessionStorage.removeItem(key);
      } catch {
        return false;
      }
      return false;
    }
  }

  function clear(workspaceId: string, nodeId: string, submitted?: Draft) {
    const key = keyFor(workspaceId, nodeId);
    if (submitted && memory.get(key) !== submitted) return;
    memory.delete(key);
    try {
      const storage = window.sessionStorage;
      if (submitted && storage.getItem(key) !== JSON.stringify(submitted)) return;
      storage.removeItem(key);
    } catch {
      memory.set(key, null);
    }
  }

  function bind(container: HTMLElement, workspaceId: string, nodeId: string) {
    const form = container.querySelector<HTMLFormElement>('#pulse-h5-edit-form');
    const title = form?.querySelector<HTMLInputElement>('#pulse-h5-edit-title');
    if (!form || !title) return;
    const body = form.querySelector<HTMLInputElement | HTMLTextAreaElement>('#pulse-h5-edit-body');
    const meta = form.querySelector<HTMLElement>('.pulse-h5-reader-meta');
    const label = meta?.textContent ?? '';
    const initialTitle = title.value;
    const initialBody = body?.value;
    const en = typeof document !== 'undefined' && document.documentElement.lang.toLowerCase().startsWith('en');
    const draft = read(workspaceId, nodeId);
    if (draft) {
      title.value = draft.title;
      if (body && draft.body !== undefined) body.value = draft.body;
      if (meta) meta.textContent = `${label} · ${en ? 'Draft restored' : '已恢复草稿'}`;
    }
    form.addEventListener('input', () => {
      if (title.value === initialTitle && body?.value === initialBody) {
        clear(workspaceId, nodeId);
        if (meta) meta.textContent = label;
        return;
      }
      const stored = write(workspaceId, nodeId, { title: title.value, body: body?.value });
      if (meta) {
        meta.textContent = `${label} · ${
          stored
            ? en
              ? 'Draft saved'
              : '草稿已暂存'
            : en
              ? 'Draft kept in page'
              : '草稿仅在当前页面保留'
        }`;
      }
    });
  }

  return { read, bind, clear };
}
