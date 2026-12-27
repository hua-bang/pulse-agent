import type { CanvasWorkspaceApi } from '../../../types';
import { deleteMobileNode } from '../mobileQuickActions';

const TOAST_ID = 'pulse-h5-toast';
let actionToastTimer: number | null = null;

export interface H5ToastAction {
  label: string;
  onAction: () => void;
}

/** Accessible H5 floating toast with optional interactive action button (e.g. Undo). */
export function showH5ActionToast(
  message: string,
  action?: H5ToastAction,
  durationMs = action ? 5000 : 2200,
): void {
  let el = document.getElementById(TOAST_ID);
  if (!el) {
    el = document.createElement('div');
    el.id = TOAST_ID;
    el.className = 'pulse-h5-toast';
    document.body.appendChild(el);
  }
  el.setAttribute('role', 'status');
  el.setAttribute('aria-live', 'polite');
  el.replaceChildren();

  const text = document.createElement('span');
  text.className = 'pulse-h5-toast__text';
  text.textContent = message;
  el.appendChild(text);

  if (action) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pulse-h5-toast__action';
    btn.textContent = action.label;
    btn.addEventListener('click', () => {
      if (actionToastTimer !== null) {
        window.clearTimeout(actionToastTimer);
        actionToastTimer = null;
      }
      el?.classList.remove('is-visible');
      action.onAction();
    });
    el.appendChild(btn);
  }

  el.classList.add('is-visible');
  if (actionToastTimer !== null) window.clearTimeout(actionToastTimer);
  actionToastTimer = window.setTimeout(() => {
    actionToastTimer = null;
    el?.classList.remove('is-visible');
  }, durationMs);
}

const isIncidentEdge = (edge: unknown, nodeId: string): boolean => {
  const rec = edge as {
    fromNode?: string;
    toNode?: string;
    source?: { nodeId?: string };
    target?: { nodeId?: string };
  };
  return (
    rec.fromNode === nodeId
    || rec.toNode === nodeId
    || rec.source?.nodeId === nodeId
    || rec.target?.nodeId === nodeId
  );
};

/**
 * Deletes a node on H5 and shows a 5-second Undo toast that restores the node
 * and its incident edges if the user taps Undo.
 */
export async function deleteMobileNodeWithUndo(
  api: CanvasWorkspaceApi,
  workspaceId: string,
  nodeId: string,
  label: string,
  onChanged: () => Promise<void> | void,
): Promise<boolean> {
  const loaded = await api.store.load(workspaceId);
  const snapshot = loaded.data;
  const deletedNode = snapshot?.nodes?.find((n) => n.id === nodeId);
  if (!loaded.ok || !deletedNode || !snapshot) return false;
  const deletedEdges = (snapshot?.edges ?? []).filter((edge) => isIncidentEdge(edge, nodeId));

  const ok = await deleteMobileNode(api, workspaceId, nodeId, snapshot);
  if (!ok) return false;
  await onChanged();

  const en = typeof document !== 'undefined' && document.documentElement.lang.toLowerCase().startsWith('en');
  showH5ActionToast(label, {
    label: en ? 'Undo' : '撤销',
    onAction: () => {
      void (async () => {
        const current = await api.store.load(workspaceId);
        const doc = current.data;
        if (!current.ok || !doc) {
          return showH5ActionToast(
            en ? 'Workspace or connection changed; cannot undo' : '工作区或连接已变化，无法撤销',
          );
        }
        const nodes = (doc.nodes ?? []).some((n) => n.id === deletedNode.id)
          ? (doc.nodes ?? [])
          : [...(doc.nodes ?? []), deletedNode];
        const existingEdgeIds = new Set((doc.edges ?? []).map((e) => e.id));
        const restoredEdges = deletedEdges.filter((e) => !existingEdgeIds.has(e.id));
        const edges = [...(doc.edges ?? []), ...restoredEdges];
        const saved = await api.store.save(workspaceId, { ...doc, nodes, edges });
        if (saved.ok) {
          await onChanged();
          showH5ActionToast(en ? 'Restored' : '已恢复');
        }
      })();
    },
  });
  return true;
}

/** Requires a second tap within 3 seconds before running a destructive H5 action. */
export function armTwoTapConfirm(
  btn: HTMLButtonElement,
  confirmLabel = typeof document !== 'undefined' && document.documentElement.lang.toLowerCase().startsWith('en')
    ? 'Confirm'
    : '确认',
): boolean {
  if (btn.dataset.confirmRemove === '1') return true;
  btn.dataset.confirmRemove = '1';
  const prevNodes = Array.from(btn.childNodes);
  btn.textContent = confirmLabel;
  window.setTimeout(() => {
    if (btn.isConnected && btn.dataset.confirmRemove === '1') {
      delete btn.dataset.confirmRemove;
      btn.replaceChildren(...prevNodes);
    }
  }, 3000);
  return false;
}
