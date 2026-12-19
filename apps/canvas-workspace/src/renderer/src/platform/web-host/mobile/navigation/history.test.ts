// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { mountMobileWebShell } from '../../mobileShell';
import { H5_OPEN_SESSION_EVENT } from '../../types';
import type { MobileApi } from '../workspaceSwitch';
import { bindH5History, type Visit } from './history';

let cleanup: () => void;
afterEach(() => {
  cleanup?.();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.pulseWeb;
  delete document.documentElement.dataset.pulseH5CanvasChat;
  history.replaceState(null, '', '/');
  document.body.replaceChildren();
});

function setup() {
  vi.stubGlobal('innerWidth', 390);
  document.documentElement.dataset.pulseWeb = 'true';
  const host = document.createElement('div');
  host.innerHTML = '<dialog class="pulse-h5-switch"></dialog><div data-h5-view="duty" hidden></div>';
  document.body.append(host);
  history.replaceState({ other: 42 }, '', '/?keep=1');
  const push = vi.spyOn(history, 'pushState');
  const initial: Visit = {
    tab: 'chat', chatScope: 'global', workspaceId: 'project', filter: { kind: 'all' }, search: '',
  };
  const restore = vi.fn();
  const closeCanvasChat = vi.fn();
  let live = initial;
  const browser = bindH5History({
    host, read: () => ({ ...live }), restore,
    openToday: vi.fn(), closeCanvasChat, openCanvasChat: vi.fn(), cancelSwitch: vi.fn(),
  });
  cleanup = browser.destroy;
  const visit = (next: Partial<Visit>) => {
    live = { ...initial, ...next };
    browser.record(live.page);
  };
  const traverse = (state: unknown) => window.dispatchEvent(new PopStateEvent('popstate', { state }));
  return { host, push, restore, visit, traverse, closeCanvasChat };
}

it('records one entry per tab change and restores the exact page in both directions', () => {
  const { visit, push, traverse, restore } = setup();
  const chat = history.state;
  const page = { workspaceId: 'another-project', sessionId: 'release' };
  window.dispatchEvent(new CustomEvent('pulse-h5-session-resolved', { detail: page }));
  visit({ tab: 'canvas' });
  const canvas = history.state;
  visit({ tab: 'canvas' });
  visit({ tab: 'chat' });
  const next = history.state;
  traverse(canvas);
  expect(restore).toHaveBeenLastCalledWith(expect.objectContaining({ tab: 'canvas' }));
  traverse(chat);
  expect(restore).toHaveBeenLastCalledWith(expect.objectContaining({ page, workspaceId: 'project' }));
  traverse(next);
  expect(restore).toHaveBeenLastCalledWith(expect.objectContaining({ tab: 'chat' }));
  expect(push).toHaveBeenCalledTimes(2);
  expect(history.state.other).toBe(42);
  expect(location.search).toBe('?keep=1');
});

it.each(['drawer', 'node-sheet', 'sheet'])('dismisses the %s through its own close handler before leaving the tab', async kind => {
  const { traverse, restore, push } = setup();
  const base = history.state;
  const panel = document.createElement('div');
  panel.id = 'pulse-h5-' + kind + '-backdrop';
  panel.className = 'is-open';
  panel.onclick = () => panel.classList.remove('is-open');
  document.body.append(panel);
  await vi.waitFor(() => expect(push).toHaveBeenCalledOnce());
  traverse(base);
  expect(panel.classList.contains('is-open')).toBe(false);
  expect(restore).not.toHaveBeenCalled();
});

it('hands the node sheet entry to Ask Agent until an explicit back traversal', async () => {
  const { visit, push, traverse, closeCanvasChat, restore } = setup();
  visit({ tab: 'canvas' });
  const canvas = history.state;
  const sheet = document.createElement('div');
  sheet.id = 'pulse-h5-node-sheet-backdrop';
  sheet.className = 'is-open';
  document.body.append(sheet);
  await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(2));

  const replace = vi.spyOn(history, 'replaceState');
  const back = vi.spyOn(history, 'back').mockImplementation(() => {});
  sheet.classList.remove('is-open');
  document.documentElement.dataset.pulseH5CanvasChat = 'half';
  await vi.waitFor(() => expect(replace).toHaveBeenCalledOnce());
  sheet.remove();
  await new Promise(requestAnimationFrame);
  expect(back).not.toHaveBeenCalled();
  expect(closeCanvasChat).not.toHaveBeenCalled();
  expect(push).toHaveBeenCalledTimes(2);

  traverse(canvas);
  expect(closeCanvasChat).toHaveBeenCalledOnce();
  expect(restore).not.toHaveBeenCalled();
});

it('reuses Today for successive tasks and returns directly to the reader', async () => {
  const { host, visit, traverse, restore, push } = setup();
  visit({ tab: 'cards', reader: 'note' });
  const reader = history.state;
  const today = host.querySelector<HTMLElement>('[data-h5-view="duty"]')!;
  today.hidden = false;
  await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(2));
  today.hidden = true;
  for (const sessionId of ['one', 'two']) {
    const page = { workspaceId: 'review', sessionId };
    visit({ page, task: { ...page, title: 'Release' } });
  }
  const task = history.state;
  traverse(reader);
  expect(restore).toHaveBeenLastCalledWith(expect.objectContaining({ reader: 'note' }));
  traverse(task);
  expect(restore).toHaveBeenLastCalledWith(expect.objectContaining({
    workspaceId: 'project', page: { workspaceId: 'review', sessionId: 'two' },
  }));
  expect(push).toHaveBeenCalledTimes(2);
});

it('leaves unrelated and desktop history to the host', () => {
  const { visit, traverse, push, restore } = setup();
  traverse({ unrelated: true });
  vi.stubGlobal('innerWidth', 1280);
  visit({ tab: 'canvas' });
  traverse(history.state);
  expect(restore).not.toHaveBeenCalled();
  expect(push).not.toHaveBeenCalled();
});

it('retries only the failed task and keeps the original project active', async () => {
  vi.stubGlobal('innerWidth', 390);
  const target = { workspaceId: 'review', sessionId: 'pending' };
  const attention = [{ ...target, title: 'Review', runId: 'run', requestId: 'reply' }];
  vi.stubGlobal('fetch', async () => Response.json({ ok: true, attention }));
  const save = vi.fn();
  const workspaces = [{ id: 'original', name: 'Original' }, { id: 'review', name: 'Review' }];
  const api = {
    store: {
      save,
      load: async (id: string) => ({
        ok: true,
        data: id === '__workspaces__' ? { activeId: 'original', workspaces } : { nodes: [] },
      }),
      onExternalUpdate: () => () => {},
    },
    remoteVps: {},
  } as unknown as MobileApi;
  cleanup = mountMobileWebShell(api, {
    role: 'collaborator', endpoint: 'https://example.test', token: 'test', clientId: 'test', senderName: 'test',
  });
  const opened = vi.fn();
  window.addEventListener(H5_OPEN_SESSION_EVENT, opened);
  try {
    const click = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!.click();
    await vi.waitFor(() => expect(document.querySelector('[data-h5-today-badge]:not([hidden])')).toBeTruthy());
    click('[data-h5-today-tab]');
    click('.pulse-h5-attention button');
    await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce());
    const fail = () => window.dispatchEvent(new CustomEvent('pulse-h5-session-failed', { detail: target }));
    fail();
    click('.pulse-h5-toast__action');
    expect(opened).toHaveBeenCalledTimes(2);
    expect(opened).toHaveBeenLastCalledWith(expect.objectContaining({ detail: target }));
    fail();
    click('.pulse-h5-return');
    click('.pulse-h5-toast__action');
    expect(opened).toHaveBeenCalledTimes(2);
    expect(save).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener(H5_OPEN_SESSION_EVENT, opened);
  }
});
