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
});
