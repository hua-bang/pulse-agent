// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import {
  getChatComposerDraft,
  resetChatComposerDraftsForTests,
  updateChatComposerDraft,
} from '../../../../composer/chatComposerDraftStore';
import { useChatPageNewSession } from '../useChatPageNewSession';
import {
  H5_DRAFT_RESUME_EVENT,
  type H5DraftResume,
} from '../../../../../../platform/web-host/mobile/chatDraftBridge';
import { subscribeChatComposerDraft } from '../../../../composer/chatComposerDraftStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('useChatPageNewSession', () => {
  it('starts the primary New chat as an unassigned draft even from a workspace', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const handleNewSession = vi.fn(async () => ({ ok: true }));
    const onCreateNewSessionInScope = vi.fn(async () => ({
      ok: true as const,
      activeSessionId: 'global-draft',
    }));

    const Harness = () => {
      const newSession = useChatPageNewSession({
        agentScope: { kind: 'workspace', workspaceId: 'workspace-a' },
        sessionStoreId: 'workspace-a',
        sessionLoading: false,
        busyElsewhere: false,
        pendingSessionId: null,
        focusInput: vi.fn(),
        handleNewSession,
        onCreateNewSessionInScope,
      });
      return (
        <button type="button" onClick={(event) => newSession.handleNewSessionFromRail(event.currentTarget)}>
          New chat
        </button>
      );
    };

    await act(async () => root.render(<Harness />));
    await act(async () => {
      host.querySelector('button')?.click();
      await Promise.resolve();
    });

    expect(onCreateNewSessionInScope).toHaveBeenCalledWith({ kind: 'global' });
    expect(handleNewSession).not.toHaveBeenCalled();

    act(() => root.unmount());
    host.remove();
  });

  it.each([
    [true, 320, 'topbar', true],
    [true, 390, 'rail', false],
    [true, 1280, 'topbar', false],
    [false, 390, 'topbar', false],
    [true, 390, 'workspace', true],
  ] as const)('web=%s width=%i %s creates in workspace=%s', async (web, width, entry, sameScope) => {
    vi.stubGlobal('__PULSE_WEB_HOST__', web);
    vi.stubGlobal('innerWidth', width);
    document.documentElement.dataset.pulseH5Tab = 'chat';
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const handleNewSession = vi.fn(async () => ({ ok: true }));
    const onCreateNewSessionInScope = vi.fn(async () => ({
      ok: true as const,
      activeSessionId: 'workspace-b',
    }));

    const Harness = () => {
      const newSession = useChatPageNewSession({
        agentScope: { kind: 'workspace', workspaceId: 'workspace-a' },
        sessionStoreId: 'workspace-a',
        sessionLoading: false,
        busyElsewhere: false,
        pendingSessionId: null,
        focusInput: vi.fn(),
        handleNewSession,
        onCreateNewSessionInScope,
      });
      return (
        <button type="button" onClick={(event) => {
          if (entry === 'topbar') newSession.handleNewSessionFromTopbar();
          if (entry === 'rail') newSession.handleNewSessionFromRail(event.currentTarget);
          if (entry === 'workspace') newSession.handleNewSessionInWorkspace('workspace-a', event.currentTarget);
        }}>
          New chat in workspace
        </button>
      );
    };

    await act(async () => root.render(<Harness />));
    await act(async () => {
      host.querySelector('button')?.click();
      await Promise.resolve();
    });

    vi.unstubAllGlobals();
    delete document.documentElement.dataset.pulseH5Tab;
    expect(handleNewSession).toHaveBeenCalledTimes(sameScope ? 1 : 0);
    expect(onCreateNewSessionInScope).toHaveBeenCalledTimes(sameScope ? 0 : 1);
    if (!sameScope) expect(onCreateNewSessionInScope).toHaveBeenCalledWith({ kind: 'global' });

    act(() => root.unmount());
    host.remove();
  });

  it.each([
    [false, 'workspace'],
    [false, 'rail'],
    [true, 'workspace'],
    [true, 'rail'],
  ] as const)('h5=%s %s New chat preserves session and unassigned drafts', async (h5, entry) => {
    vi.stubGlobal('__PULSE_WEB_HOST__', h5);
    vi.stubGlobal('innerWidth', h5 ? 390 : 1280);
    document.documentElement.dataset.pulseH5Tab = 'chat';
    resetChatComposerDraftsForTests();
    const write = (key: string, input: string) => updateChatComposerDraft(key, previous => ({ ...previous, input }));
    write('workspace-a::a-1', 'A1 draft');
    write('workspace-a', 'stale A scope draft');
    write('__global_chat__', 'stale global scope draft');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const handleNewSession = vi.fn(async () => ({ ok: true }));
    const onCreateNewSessionInScope = vi.fn(async () => ({ ok: true as const, activeSessionId: 'g-new' }));

    const Harness = () => {
      const newSession = useChatPageNewSession({
        agentScope: { kind: 'workspace', workspaceId: 'workspace-a' },
        sessionStoreId: 'workspace-a',
        sessionLoading: false,
        busyElsewhere: false,
        pendingSessionId: null,
        focusInput: vi.fn(),
        handleNewSession,
        onCreateNewSessionInScope,
      });
      return (
        <button type="button" onClick={(event) => {
          if (entry === 'rail') newSession.handleNewSessionFromRail(event.currentTarget);
          else newSession.handleNewSessionInWorkspace('workspace-a', event.currentTarget);
        }}>
          New chat
        </button>
      );
    };

    await act(async () => root.render(<Harness />));
    await act(async () => {
      host.querySelector('button')?.click();
      await Promise.resolve();
    });

    vi.unstubAllGlobals();
    delete document.documentElement.dataset.pulseH5Tab;
    const sameScope = entry === 'workspace';
    expect(handleNewSession).toHaveBeenCalledTimes(sameScope ? 1 : 0);
    expect(onCreateNewSessionInScope).toHaveBeenCalledTimes(sameScope ? 0 : 1);
    expect(getChatComposerDraft('workspace-a::a-1').input).toBe('A1 draft');
    expect(getChatComposerDraft('workspace-a').input).toBe('stale A scope draft');
    expect(getChatComposerDraft('__global_chat__').input).toBe('stale global scope draft');
    if (!sameScope) {
      expect(getChatComposerDraft('__global_chat__::g-new').input).toBe('');
    }

    act(() => root.unmount());
    host.remove();
    resetChatComposerDraftsForTests();
  });

  describe('H5 unassigned draft resume', () => {
    async function resume(storeId: string, created: string, options: { sameStore?: boolean; openFirst?: boolean } = {}) {
      vi.stubGlobal('__PULSE_WEB_HOST__', true);
      vi.stubGlobal('innerWidth', 390);
      document.documentElement.dataset.pulseH5Tab = 'chat';
      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);
      const handleNewSession = vi.fn(async () => ({ ok: true, activeSessionId: created }));
      const onCreateNewSessionInScope = vi.fn(async () => ({ ok: true as const, activeSessionId: created }));
      if (options.openFirst) subscribeChatComposerDraft(`${storeId}::${created}`, () => {});
      const Harness = () => {
        useChatPageNewSession({
          agentScope: { kind: 'global' },
          sessionStoreId: options.sameStore ? storeId : '__global_chat__',
          sessionLoading: false,
          busyElsewhere: false,
          pendingSessionId: null,
          focusInput: vi.fn(),
          handleNewSession,
          onCreateNewSessionInScope,
        });
        return null;
      };
      await act(async () => root.render(<Harness />));
      const detail: H5DraftResume = { storeId, accepted: false };
      let moved: boolean | undefined;
      await act(async () => {
        window.dispatchEvent(new CustomEvent(H5_DRAFT_RESUME_EVENT, { detail }));
        moved = await detail.done;
      });
      act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
      delete document.documentElement.dataset.pulseH5Tab;
      return { detail, moved, handleNewSession, onCreateNewSessionInScope };
    }

    it.each([
      ['a new conversation', false],
      ['a reused conversation that is already open', true],
    ])('moves a workspace draft from the global page into %s', async (_, openFirst) => {
      resetChatComposerDraftsForTests();
      updateChatComposerDraft('ws-review', previous => ({ ...previous, input: '未编号草稿甲', html: '未编号草稿甲' }));
      const { detail, moved, onCreateNewSessionInScope } = await resume('ws-review', 'review-new', { openFirst });
      expect(detail.accepted).toBe(true);
      expect(moved).toBe(true);
      expect(onCreateNewSessionInScope).toHaveBeenCalledWith({ kind: 'workspace', workspaceId: 'ws-review' });
      expect(getChatComposerDraft('ws-review::review-new').input).toBe('未编号草稿甲');
      expect(getChatComposerDraft('ws-review').input).toBe('');
      expect(getChatComposerDraft('__global_chat__::review-new').input).toBe('');
      resetChatComposerDraftsForTests();
    });

    it('binds the created ID, not the stale ID of the in-between page state', async () => {
      resetChatComposerDraftsForTests();
      updateChatComposerDraft('ws-review', previous => ({ ...previous, input: '未编号草稿甲' }));
      // While the page switches scope, its composer briefly opens Review with the old global session ID.
      let resolveCreate!: (value: { ok: true; activeSessionId: string }) => void;
      vi.stubGlobal('__PULSE_WEB_HOST__', true);
      vi.stubGlobal('innerWidth', 390);
      document.documentElement.dataset.pulseH5Tab = 'chat';
      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);
      const Harness = () => {
        useChatPageNewSession({
          agentScope: { kind: 'global' },
          sessionStoreId: '__global_chat__',
          sessionLoading: false,
          busyElsewhere: false,
          pendingSessionId: null,
          focusInput: vi.fn(),
          handleNewSession: vi.fn(async () => ({ ok: true })),
          onCreateNewSessionInScope: () => new Promise(resolve => { resolveCreate = resolve; }),
        });
        return null;
      };
      await act(async () => root.render(<Harness />));
      const detail: H5DraftResume = { storeId: 'ws-review', accepted: false };
      window.dispatchEvent(new CustomEvent(H5_DRAFT_RESUME_EVENT, { detail }));
      subscribeChatComposerDraft('ws-review::sess-h5-1', () => {});
      expect(getChatComposerDraft('ws-review::sess-h5-1').input).toBe('');
      await act(async () => {
        resolveCreate({ ok: true, activeSessionId: 'vps-real' });
        expect(await detail.done).toBe(true);
      });
      subscribeChatComposerDraft('ws-review::sess-h5-1', () => {});
      expect(getChatComposerDraft('ws-review::sess-h5-1').input).toBe('');
      expect(getChatComposerDraft('ws-review::vps-real').input).toBe('未编号草稿甲');
      act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
      delete document.documentElement.dataset.pulseH5Tab;
      resetChatComposerDraftsForTests();
    });

    it('moves a same-store draft through the page New chat path', async () => {
      resetChatComposerDraftsForTests();
      updateChatComposerDraft('__global_chat__', previous => ({ ...previous, input: 'global draft' }));
      const { moved, handleNewSession } = await resume('__global_chat__', 'g-new', { sameStore: true });
      expect(moved).toBe(true);
      expect(handleNewSession).toHaveBeenCalledTimes(1);
      expect(getChatComposerDraft('__global_chat__::g-new').input).toBe('global draft');
      resetChatComposerDraftsForTests();
    });

    it('creates nothing and keeps the store untouched when there is no draft', async () => {
      resetChatComposerDraftsForTests();
      const { moved, onCreateNewSessionInScope } = await resume('ws-review', 'review-new');
      expect(moved).toBe(false);
      expect(onCreateNewSessionInScope).not.toHaveBeenCalled();
    });

    it('keeps the draft unassigned when creation fails', async () => {
      resetChatComposerDraftsForTests();
      updateChatComposerDraft('ws-review', previous => ({ ...previous, input: 'keep' }));
      const { moved } = await resume('ws-review', '');
      expect(moved).toBe(false);
      expect(getChatComposerDraft('ws-review').input).toBe('keep');
      resetChatComposerDraftsForTests();
    });
  });
});
