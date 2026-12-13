import { Window } from 'happy-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanvasWorkspaceApi } from '../../../../../shared/api/workspace-api';
import type { WebHostAuthSession } from '../types';
import { bindMobileReaderBodyActions } from './readerActions';
import { createReaderDrafts } from './readerDrafts';

vi.mock('../mobileDrawer', () => ({ showH5Toast: vi.fn() }));

const session: WebHostAuthSession = {
  endpoint: 'https://example.invalid',
  clientId: 'phone',
  senderName: 'Test',
  role: 'admin',
  token: '',
};

function setup() {
  const drafts = createReaderDrafts(session);
  const reader = document.createElement('div');
  const toggle = document.createElement('button');
  document.body.append(reader);
  const save = vi.fn(async () => ({ ok: true }));
  const refresh = vi.fn(async () => {});
  const editing = vi.fn();
  const api = {
    store: {
      load: async () => ({ ok: true, data: { nodes: [{ id: 'note', type: 'text', data: {} }] } }),
      save,
    },
  } as unknown as CanvasWorkspaceApi;
  bindMobileReaderBodyActions({
    drafts, readerBodyEl: reader, editToggleBtn: toggle, forWrite: () => api,
    getSelectedNodeId: () => 'note',
    getActiveWorkspaceId: () => 'project',
    getMindmapZoom: () => 1,
    setMindmapZoom: vi.fn(),
    setEditingReader: editing,
    renderReader: vi.fn(),
    loadTerminalOutput: async () => {},
    refreshCanvas: refresh,
    closeReader: vi.fn(),
  });

  function open(store = drafts) {
    const form = document.createElement('form');
    form.id = 'pulse-h5-edit-form';
    const title = document.createElement('input');
    title.id = 'pulse-h5-edit-title';
    const body = document.createElement('textarea');
    body.id = 'pulse-h5-edit-body';
    const button = document.createElement('button');
    button.type = 'submit';
    form.append(title, body, button);
    reader.replaceChildren(form);
    store.bind(reader, 'project', 'note');
    return {
      title, body, button,
      input(value: string) {
        body.value = value;
        body.dispatchEvent(new window.Event('input', { bubbles: true }));
      },
      submit() {
        form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
      },
    };
  }
  return { drafts, open, save, refresh, editing, toggle };
}

describe('H5 reader drafts', () => {
  beforeEach(() => {
    const browser = new Window();
    vi.stubGlobal('window', browser);
    vi.stubGlobal('document', browser.document);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('restores title and empty body after remount without crossing projects or hosts', () => {
    const { open, drafts } = setup();
    const first = open();
    first.title.value = '标题';
    first.input('');
    const restored = open(createReaderDrafts(session));
    expect(restored.title.value).toBe('标题');
    expect(restored.body.value).toBe('');
    expect(drafts.read('other', 'note')).toBeFalsy();
    expect(createReaderDrafts({ ...session, endpoint: 'other' }).read('project', 'note')).toBeFalsy();
  });

  it('keeps the newest text in memory without resurrecting stale storage after a quota error', () => {
    const { open } = setup();
    const form = open();
    form.input('old');
    vi.spyOn(window.sessionStorage, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    form.input('new');
    expect(open().body.value).toBe('new');
    expect(createReaderDrafts(session).read('project', 'note')).toBeFalsy();
  });

  it('prevents a second write after reopening until the original write settles', async () => {
    const { open, save, refresh, editing } = setup();
    let finish!: () => void;
    save.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ ok: true });
    }));
    const first = open();
    first.input('first');
    first.submit();
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    const second = open();
    second.input('second');
    second.submit();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(save).toHaveBeenCalledOnce();
    finish();
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    expect(editing).not.toHaveBeenCalled();
    expect(second.body.value).toBe('second');
    second.submit();
    await vi.waitFor(() => expect(editing).toHaveBeenCalledWith(false));
    expect(save).toHaveBeenCalledTimes(2);
    expect(createReaderDrafts(session).read('project', 'note')).toBeFalsy();
  });

  it('retains edits made during refresh and permits retry after a failed write', async () => {
    const { open, save, refresh, editing } = setup();
    const form = open();
    form.input('first');
    save.mockRejectedValueOnce(new Error('offline'));
    form.submit();
    await vi.waitFor(() => expect(form.button.disabled).toBe(false));
    expect(createReaderDrafts(session).read('project', 'note')?.body).toBe('first');
    refresh.mockImplementationOnce(async () => form.input('later'));
    form.submit();
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    expect(editing).not.toHaveBeenCalled();
    expect(open().body.value).toBe('later');
  });

  it('does not clear a newer draft from a remounted reader when an old save resolves', async () => {
    const { open, save, refresh } = setup();
    const original = open();
    original.input('submitted');
    save.mockImplementationOnce(async () => {
      open(createReaderDrafts(session)).input('new draft');
      return { ok: true };
    });
    original.submit();
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    expect(createReaderDrafts(session).read('project', 'note')?.body).toBe('new draft');
  });

  it('discards the draft only after explicit confirmation', () => {
    const { open, toggle, editing, drafts } = setup();
    open().input('pending');
    window.confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    toggle.click();
    expect(editing).not.toHaveBeenCalled();
    expect(drafts.read('project', 'note')?.body).toBe('pending');
    toggle.click();
    expect(editing).toHaveBeenCalledWith(false);
    expect(drafts.read('project', 'note')).toBeFalsy();
  });
});
