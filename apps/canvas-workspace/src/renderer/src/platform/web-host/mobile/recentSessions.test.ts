// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentSessionInfo } from '../../../../../shared/agent-chat';
import type { H5DraftSummary } from './chatDraftBridge';
import { bindRecentSessions, type RecentOptions } from './recentSessions';

function mount(overrides: Partial<RecentOptions>) {
  const panel = document.createElement('div');
  panel.innerHTML = `
    <input class="pulse-h5-drawer-search" />
    <div class="pulse-h5-drawer-section"><div class="pulse-h5-recent"></div><div class="pulse-h5-drawer-list"></div></div>`;
  document.body.append(panel);
  const controller = new AbortController();
  const close = vi.fn();
  const opts: RecentOptions = {
    query: '',
    scopes: [{ id: 'ws-a', name: 'Alpha' }],
    listSessions: async () => [],
    openSession: () => true,
    ...overrides,
  };
  bindRecentSessions(panel, opts, close, controller.signal);
  return { panel, close, controller };
}

const draft = (storeId: string, sessionId: string | undefined, text: string): H5DraftSummary =>
  ({ storeId, sessionId, text, updatedAt: 5 });

const row = (panel: HTMLElement, sessionId: string) =>
  panel.querySelector<HTMLButtonElement>(`[data-select-session="${sessionId}"]`);

describe('recent sessions: drafts the host did not list', () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it('lists a local draft conversation only in its own authorized scope', async () => {
    const drafts = [
      draft('ws-a', 'local-1', 'unsent text'),
      draft('ws-b', 'other-project', 'not here'),
      draft('ws-a', 'listed', 'already listed'),
    ];
    const listSessions = async (): Promise<AgentSessionInfo[]> => [
      { sessionId: 'listed', title: 'Listed', messageCount: 0, date: '2026-12-19' } as AgentSessionInfo,
    ];
    const { panel } = mount({ drafts: () => drafts, listSessions });
    await vi.waitFor(() => expect(row(panel, 'local-1')).toBeTruthy());
    const local = row(panel, 'local-1')!;
    expect(local.hasAttribute('data-local-draft')).toBe(true);
    expect(local.textContent).toContain('unsent text');
    expect(row(panel, 'other-project')).toBeNull();
    // The listed conversation appears once, as a host row.
    expect(panel.querySelectorAll('[data-select-session="listed"]')).toHaveLength(1);
    expect(row(panel, 'listed')!.hasAttribute('data-local-draft')).toBe(false);
  });

  it('opens the local conversation in its owner scope', async () => {
    const openSession = vi.fn(() => true);
    const { panel } = mount({ drafts: () => [draft('ws-a', 'local-1', 'x')], openSession });
    await vi.waitFor(() => expect(row(panel, 'local-1')).toBeTruthy());
    row(panel, 'local-1')!.click();
    expect(openSession).toHaveBeenCalledWith({ workspaceId: 'ws-a', sessionId: 'local-1' });
  });

  it('keeps the draft and offers retry when the host cannot open the conversation', async () => {
    const openSession = vi.fn(() => true);
    const { panel, close } = mount({ drafts: () => [draft('ws-a', 'local-1', 'x')], openSession });
    await vi.waitFor(() => expect(row(panel, 'local-1')).toBeTruthy());
    row(panel, 'local-1')!.click();
    window.dispatchEvent(new CustomEvent('pulse-h5-session-failed', {
      detail: { workspaceId: 'ws-a', sessionId: 'local-1' },
    }));
    const status = panel.querySelector('[role="status"]')!;
    expect(status.textContent).toContain('会话尚未同步到主机，草稿仍保留');
    expect(close).not.toHaveBeenCalled();
    status.querySelector('button')!.click();
    expect(openSession).toHaveBeenCalledTimes(2);
  });

  it('does not show local rows for a scope whose list is still loading', () => {
    const { panel } = mount({
      drafts: () => [draft('ws-a', 'local-1', 'x')],
      listSessions: () => new Promise(() => {}),
    });
    expect(row(panel, 'local-1')).toBeNull();
  });

  it('includes authorized project sessions in global search only', async () => {
    const listSessions = vi.fn(async () => []);
    const { panel, controller } = mount({
      storeId: '__global_chat__',
      scopes: [{ id: '__global_chat__', name: 'Global' }, { id: 'ws-a', name: 'Alpha' }],
      drafts: () => [draft('ws-a', 'release', 'Release review'), draft('other', 'hidden', 'Release private')],
      listSessions,
    });
    const search = panel.querySelector<HTMLInputElement>('.pulse-h5-drawer-search')!;
    search.value = 'Release';
    search.dispatchEvent(new Event('input'));
    await vi.waitFor(() => expect(row(panel, 'release')?.textContent).toContain('Alpha'));
    expect(row(panel, 'hidden')).toBeNull();
    expect(listSessions.mock.calls).toEqual([['__global_chat__'], ['ws-a']]);
    controller.abort();
  });

  it('queries only the active project and distinguishes assigned and unassigned drafts', async () => {
    const listSessions = vi.fn(async () => []);
    const resumeDraft = vi.fn();
    const { panel, controller } = mount({
      storeId: 'ws-b',
      scopes: [{ id: 'ws-a', name: 'Alpha' }, { id: 'ws-b', name: 'Beta' }],
      drafts: () => [
        draft('ws-a', 'same', 'private'),
        draft('ws-b', 'same', 'assigned'),
        draft('ws-b', undefined, 'fresh'),
      ],
      listSessions,
      resumeDraft,
    });
    await vi.waitFor(() => expect(row(panel, 'same')?.textContent).toContain('assigned'));
    expect(panel.textContent).not.toContain('private');
    expect(listSessions.mock.calls).toEqual([['ws-b']]);
    expect(row(panel, 'same')?.hasAttribute('data-resume-draft')).toBe(false);
    panel.querySelector<HTMLButtonElement>('[data-resume-draft]')!.click();
    expect(resumeDraft).toHaveBeenCalledWith('ws-b');
    controller.abort();
  });

  it('pins, renames and confirms deletion for the exact session without opening it', async () => {
    const changeSession = vi.fn(async () => ({ ok: true }));
    const openSession = vi.fn(() => true);
    const { panel, controller } = mount({
      changeSession,
      openSession,
      listSessions: async () => ['newer', 'older'].map((sessionId, index) => ({
        sessionId,
        title: sessionId,
        isCurrent: false,
        messageCount: 2,
        date: '2026-12-19',
        updatedAt: 10 - index,
      })),
    });
    await vi.waitFor(() => expect(row(panel, 'older')).toBeTruthy());
    const item = () => row(panel, 'older')!.parentElement!;
    const more = () => item().querySelector<HTMLButtonElement>('[data-session-more]')!.click();
    const button = (label: string) => Array.from(item().querySelectorAll('button'))
      .find(button => button.textContent === label)!;
    const target = { workspaceId: 'ws-a', sessionId: 'older' };
    more();
    button('置顶').click();
    await vi.waitFor(() => expect(panel.querySelector('[data-select-session]')).toBe(row(panel, 'older')));
    expect(changeSession).toHaveBeenCalledWith(target, { kind: 'pin', pinned: true });
    more();
    button('重命名').click();
    item().querySelector('input')!.value = '  复核  ';
    button('保存').click();
    await vi.waitFor(() => expect(row(panel, 'older')?.textContent).toContain('复核'));
    expect(changeSession).toHaveBeenCalledWith(target, { kind: 'rename', title: '复核' });
    more();
    button('删除').click();
    expect(changeSession).toHaveBeenCalledTimes(2);
    button('确认删除').click();
    await vi.waitFor(() => expect(row(panel, 'older')).toBeNull());
    expect(changeSession).toHaveBeenCalledWith(target, { kind: 'delete' });
    expect(row(panel, 'newer')).toBeTruthy();
    expect(openSession).not.toHaveBeenCalled();
    controller.abort();
  });

  it('keeps the current session on failure and opens its successor only after confirmed deletion', async () => {
    const openSession = vi.fn(() => true);
    const changeSession = vi.fn()
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: true, activeSessionId: 'next' });
    const { panel, controller } = mount({
      storeId: 'ws-a',
      page: { workspaceId: 'ws-a', sessionId: 'current' },
      listSessions: async () => ['current', 'next'].map(sessionId => ({
        sessionId,
        title: sessionId,
        date: '2026-12-19',
        messageCount: 1,
        isCurrent: sessionId === 'current',
      })),
      changeSession,
      openSession,
    });
    await vi.waitFor(() => expect(row(panel, 'current')).toBeTruthy());
    panel.querySelector<HTMLButtonElement>('[data-session-more]')!.click();
    const remove = panel.querySelector<HTMLButtonElement>('[data-session-delete]')!;
    remove.click();
    remove.click();
    await vi.waitFor(() => expect(panel.querySelector('[role="alert"]')).toBeTruthy());
    expect(row(panel, 'current')?.getAttribute('aria-current')).toBe('true');
    expect(openSession).not.toHaveBeenCalled();
    expect(changeSession).toHaveBeenCalledWith(
      { workspaceId: 'ws-a', sessionId: 'current' },
      { kind: 'delete', nextSessionId: 'next' },
    );
    const retry = panel.querySelector<HTMLButtonElement>('[data-session-delete]')!;
    retry.click();
    expect(changeSession).toHaveBeenCalledTimes(1);
    retry.click();
    await vi.waitFor(() => expect(row(panel, 'current')).toBeNull());
    expect(openSession).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'ws-a', sessionId: 'next' });
    controller.abort();
  });
});
