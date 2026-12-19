import { H5_ASK_NODE_EVENT, H5_CHAT_HEADER_CHANGE, H5_COMPOSER_READY_EVENT } from '../types';
import './nodeMention.css';

const send = '.chat-send-btn:not(.chat-send-btn--stop)';
let active: { pause: () => void; resume: () => void; dispose: () => void } | undefined;

// Task navigation temporarily hides the workspace dock and calls its normal close handler.
export function pauseTaskMention() {
  const original = active;
  original?.pause();
  return original;
}

export function requestNodeMention(workspaceId: string, nodeId: string, failed: () => void) {
  active?.dispose();
  const shell = document.querySelector('.pulse-h5-shell');
  const card = Array.from(document.querySelectorAll<HTMLElement>('[data-h5-node]'))
    .find(item => item.dataset.h5Node === nodeId);
  const canvasNode = Array.from(document.querySelectorAll<HTMLElement>('.canvas-node[data-node-id]'))
    .find(item => item.dataset.nodeId === nodeId);
  const english = document.documentElement.lang.toLowerCase().startsWith('en');
  const row = document.createElement('div');
  row.className = 'pulse-h5-reference';
  row.setAttribute('role', 'status');
  const title = document.createElement('strong');
  title.textContent = card?.querySelector('.pulse-h5-card-title')?.textContent
    || canvasNode?.querySelector('.node-title, .canvas-node-mobile-lite__title')?.textContent
    || (!document.documentElement.dataset.pulseH5CanvasChat && shell?.querySelector('.pulse-h5-reader-title')?.textContent)
    || (english ? 'Selected card' : '所选卡片');
  const destination = document.createElement('small');
  const subject = document.createElement('div');
  subject.append(title, destination);
  const status = document.createElement('span');
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.textContent = english ? 'Retry' : '重试';
  retry.onclick = start;
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.textContent = english ? 'Remove' : '移除引用';
  remove.setAttribute('aria-label', english ? 'Remove reference' : '移除引用');
  remove.onclick = () => {
    const chip = state === 'ready' ? findChip() : undefined;
    const editor = chip?.parentElement?.closest('[contenteditable]');
    dispose();
    if (chip && editor) {
      chip.remove();
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    }
  };
  row.append(subject, status, retry, remove);

  let state: 'loading' | 'failed' | 'ready' = 'loading';
  let paused = false;
  let timeout = 0;
  let observed: HTMLElement | null = null;
  let guarded: HTMLElement | null = null;
  const observer = new MutationObserver(sync);
  const owner = { pause, resume, dispose };

  function container() {
    const hosts = Array.from(document.querySelectorAll<HTMLElement>('[data-h5-mention-host]'));
    return hosts.find(host => host.dataset.h5MentionHost === workspaceId)
      ?? hosts.find(host => !host.dataset.h5MentionHost);
  }

  function findChip() {
    const chips = container()?.querySelectorAll<HTMLElement>('[contenteditable] [data-mention-kind="node"]');
    return Array.from(chips ?? []).find(({ dataset }) =>
      dataset.nodeId === nodeId && (!dataset.workspaceId || dataset.workspaceId === workspaceId));
  }

  function sync() {
    if (paused || active !== owner) return;
    if (window.innerWidth > 768 || (shell && !shell.isConnected)) return dispose();
    const box = container();
    if (box && observed !== box) {
      observer.observe(box, { childList: true, subtree: true });
      observed = box;
    }
    const header = box?.closest('.chat-panel')?.querySelector<HTMLElement>('[data-chat-surface="dock"]');
    const data = header?.dataset;
    const project = data?.chatWorkspace || shell?.querySelector('[data-h5-canvas-ws-label]')?.textContent;
    const session = data?.chatStore === workspaceId ? data.chatTitle : undefined;
    const label = [project, session].filter(Boolean).join(' · ');
    if (destination.textContent !== label) destination.textContent = label;
    const chip = findChip();
    if (state === 'ready' && !chip) return dispose();
    const button = box?.querySelector<HTMLElement>(send);
    const blocked = state === 'ready' ? null : button ?? null;
    if (guarded !== blocked) {
      guarded?.removeAttribute('inert');
      guarded = blocked;
      guarded?.setAttribute('inert', '');
    }
    const parent = box ?? shell;
    if (parent && row.parentElement !== parent) parent.prepend(row);
  }

  function guard(event: Event) {
    if (paused || state === 'ready' || !(event.target instanceof Element)) return;
    const target = event.target;
    if (!container()?.contains(target)) return;
    if (!target.closest(send)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  function stopDelivery() {
    window.clearTimeout(timeout);
    window.removeEventListener(H5_COMPOSER_READY_EVENT, deliver);
  }

  function render(next: typeof state) {
    state = next;
    row.dataset.state = next;
    // Once inserted, the editor chip carries the card name. Keep the destination visible.
    title.hidden = next === 'ready';
    status.textContent = english
      ? { ready: 'Added', loading: 'Adding…', failed: 'Card not added' }[next]
      : { ready: '已引用', loading: '正在引用…', failed: '引用失败，暂不能发送' }[next];
    retry.hidden = next !== 'failed';
    sync();
  }

  function deliver() {
    if (window.innerWidth > 768) return dispose();
    const detail = { workspaceId, nodeId, accepted: false };
    window.dispatchEvent(new CustomEvent(H5_ASK_NODE_EVENT, { detail }));
    if (!detail.accepted) return;
    const chip = findChip();
    if (!chip && container()) return;
    stopDelivery();
    const label = chip?.querySelector('.chat-mention-chip-label')?.textContent;
    if (label) title.textContent = label;
    render('ready');
  }

  function start() {
    stopDelivery();
    render('loading');
    if (active !== owner) return;
    timeout = window.setTimeout(() => {
      stopDelivery();
      render('failed');
      if (!row.isConnected) failed();
    }, 4000);
    window.addEventListener(H5_COMPOSER_READY_EVENT, deliver);
    deliver();
  }

  function pause() {
    paused = true;
    stopDelivery();
    window.removeEventListener(H5_CHAT_HEADER_CHANGE, sync);
    window.removeEventListener(H5_COMPOSER_READY_EVENT, sync);
    observer.disconnect();
    observed = null;
    row.remove();
    guarded?.removeAttribute('inert');
    guarded = null;
  }

  function resume() {
    paused = false;
    window.addEventListener(H5_CHAT_HEADER_CHANGE, sync);
    window.addEventListener(H5_COMPOSER_READY_EVENT, sync);
    if (shell?.parentElement) observer.observe(shell.parentElement, { childList: true });
    // A remounted editor can restore the text before it restores its chips.
    if (state === 'loading' || (state === 'ready' && !findChip())) start();
    else sync();
  }

  function dispose() {
    if (active !== owner) return;
    pause();
    active = undefined;
    window.removeEventListener('click', guard, true);
    window.removeEventListener('resize', sync);
  }

  active = owner;
  window.addEventListener('click', guard, true);
  window.addEventListener('resize', sync);
  resume();
  return () => {
    if (!paused) dispose();
  };
}
