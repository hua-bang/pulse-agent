// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountMobileWebShell } from '../mobileShell';
import { H5_OPEN_SESSION_EVENT } from '../types';
import type { MobileApi } from './workspaceSwitch';

const source = { workspaceId: 'a', sessionId: 'same' };
const target = { workspaceId: 'b', sessionId: 'same' };
const get = (selector: string) => document.querySelector<HTMLElement>(selector)!;
const resolved = (detail: typeof source) => window.dispatchEvent(new CustomEvent('pulse-h5-session-resolved', { detail }));
const opened = vi.fn();
let unmount: () => void;

afterEach(() => {
  window.removeEventListener(H5_OPEN_SESSION_EVENT, opened);
  unmount?.();
  opened.mockClear();
  vi.unstubAllGlobals();
  window.history.replaceState({}, '', '/');
  document.body.replaceChildren();
});

describe('Today cross-project return', () => {
  it.each(['.pulse-h5-return', '.pulse-h5-keyboard-back'])('restores the exact page and its reading position via %s', async back => {
    vi.stubGlobal('innerWidth', 390);
    window.history.replaceState({}, '', '/?h5_scope=global&h5_tab=chat');
    const run = { ...target, runId: 'run', title: '巡检', requestId: 'approval' };
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true, attention: [run], items: [] })));
    const workspaces = [{ id: 'a', name: '项目 A' }, { id: 'b', name: '项目 B' }];
    const api = {
      store: {
        load: async (id: string) => ({
          ok: true,
          data: id === '__workspaces__' ? { activeId: 'a', workspaces } : { nodes: [], edges: [] },
        }),
        onExternalUpdate: () => () => {},
      },
      remoteVps: {},
    } as unknown as MobileApi;
    document.body.innerHTML = `
      <div class="chat-page-body">
        <div data-chat-surface="page" data-chat-store="a" data-chat-session="same" data-chat-title="发布计划"></div>
        <div class="chat-messages"></div>
      </div>`;
    unmount = mountMobileWebShell(api, {
      role: 'admin', token: 'test', endpoint: 'https://example.test', clientId: 'test', senderName: 'test',
    });
    get('[data-h5-tab="chat"]').click();
    window.addEventListener(H5_OPEN_SESSION_EVENT, opened);
    await vi.waitFor(() => expect(get('[data-h5-today-badge]:not([hidden])')).toBeTruthy());
    const thread = get('.chat-messages');
    thread.scrollTop = 137;
    const today = get('[data-h5-today-tab]');
    const list = get('[data-h5-view="duty"]');
    today.click();
    expect(today.getAttribute('aria-current')).toBe('page');
    expect(list.hidden).toBe(false);
    expect(list.querySelectorAll('.pulse-h5-attention button')).toHaveLength(1);
    expect(opened).not.toHaveBeenCalled();
    get('.pulse-h5-attention button').click();
    await vi.waitFor(() => expect(opened).toHaveBeenCalledWith(expect.objectContaining({ detail: target })));
    resolved(target);

    thread.scrollTop = 64;
    today.click();
    expect(list.hidden).toBe(false);
    expect(get('.pulse-h5-attention [aria-current="true"]').textContent).toContain(run.title);
    get('[data-h5-action="close-today"]').click();
    expect(list.hidden).toBe(true);
    expect(get('[data-h5-tab="chat"]').getAttribute('aria-current')).toBe('page');
    expect(get('.pulse-h5-task-info').textContent).toContain(run.title);
    expect(get('.pulse-h5-return').hidden).toBe(false);
    expect(get('[data-h5-next]').hidden).toBe(true);
    expect(thread.scrollTop).toBe(64);
    expect(opened).toHaveBeenCalledOnce();

    thread.scrollTop = 0;
    get(back).click();
    expect(opened).toHaveBeenCalledTimes(2);
    expect(opened).toHaveBeenLastCalledWith(expect.objectContaining({ detail: source }));
    resolved(target);
    await new Promise(requestAnimationFrame);
    expect(thread.scrollTop).toBe(0);
    resolved(source);
    await vi.waitFor(() => expect(thread.scrollTop).toBe(137));
  });
});
