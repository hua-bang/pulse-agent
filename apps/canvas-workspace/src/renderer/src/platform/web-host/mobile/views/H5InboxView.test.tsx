// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanvasWorkspaceApi } from '../../../../../../shared/api/workspace-api';
import { mountMobileWebShell } from '../../mobileShell';
import {
  H5_OPEN_SESSION_EVENT,
  H5_SELECT_WORKSPACE_EVENT,
  H5_SEND_PROMPT_EVENT,
  type H5WorkspaceSelection,
  type WebHostAuthSession,
} from '../../types';

function createInboxMockApi() {
  const listSessions = vi.fn(
    async ({ scope }: { scope: { kind: string; workspaceId?: string } }) => ({
      ok: true,
      sessions:
        scope.kind === 'workspace' && scope.workspaceId === 'ws-1'
          ? [
              {
                sessionId: 'sess-1',
                title: 'H5 Redesign Task',
                preview: 'Check mobile layout',
                messageCount: 2,
                date: '2026-12-20',
                updatedAt: Date.now() - 3_600_000,
              },
            ]
          : [],
    }),
  );
  const newSession = vi.fn(async () => ({ ok: true, activeSessionId: 'sess-new-1' }));

  const api = {
    store: {
      load: vi.fn(async (id: string) => {
        if (id === '__workspaces__') {
          return {
            ok: true,
            data: {
              workspaces: [
                { id: 'ws-1', name: 'pulse-agent' },
                { id: 'ws-2', name: 'notes' },
              ],
              activeId: 'ws-1',
            },
          };
        }
        return { ok: true, data: { version: 1, nodes: [], edges: [] } };
      }),
      save: vi.fn(async () => ({ ok: true })),
      onExternalUpdate: vi.fn(() => () => {}),
    },
    agent: { listSessions, newSession },
    pty: { getScrollback: vi.fn(async () => ({ ok: true, text: '' })) },
    remoteVps: { getPresence: vi.fn(async () => ({ ok: true, peers: [] })) },
  } as unknown as CanvasWorkspaceApi;

  return { api, listSessions, newSession };
}

const session: WebHostAuthSession = {
  endpoint: 'https://macbook.local:4770',
  token: 'tok-123',
  role: 'admin',
  clientId: 'c1',
  senderName: 'Jasper',
};

describe('H5 Inbox-First mobile views', () => {
  let unmount: (() => void) | null = null;
  const confirmSelection = (event: Event) => {
    (event as CustomEvent<H5WorkspaceSelection>).detail.confirmed = true;
  };

  beforeEach(() => {
    window.addEventListener(H5_SELECT_WORKSPACE_EVENT, confirmSelection);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ ok: true, items: [], attention: [] })),
    );
  });

  afterEach(() => {
    window.removeEventListener(H5_SELECT_WORKSPACE_EVENT, confirmSelection);
    vi.unstubAllGlobals();
    unmount?.();
    unmount = null;
    document.body.innerHTML = '';
  });

  it('lands on Inbox by default, opens Device Sheet, and jumps to Canvas or Chat with back-to-Inbox', async () => {
    const { api } = createInboxMockApi();
    unmount = mountMobileWebShell(api, session);

    expect(document.documentElement.dataset.pulseH5Tab).toBe('inbox');
    await vi.waitFor(() =>
      expect(document.querySelector('[data-h5-inbox-session="sess-1"]')).toBeTruthy(),
    );
    expect(document.querySelector('[data-h5-device-pill]')?.textContent).toContain(
      'macbook.local:4770',
    );

    // Open Devices bottom sheet from topbar device pill
    document.querySelector<HTMLButtonElement>('[data-h5-device-pill]')!.click();
    await vi.waitFor(() => expect(document.querySelector('[data-h5-devices-sheet]')).toBeTruthy());
    expect(document.querySelector('[data-h5-connect-device]')).toBeTruthy();
    document.querySelector<HTMLButtonElement>('[data-h5-devices-close]')!.click();
    await vi.waitFor(() => expect(document.querySelector('[data-h5-devices-sheet]')).toBeNull());

    // Open session -> switches to Chat -> back button returns to Inbox
    const opened = vi.fn();
    window.addEventListener(H5_OPEN_SESSION_EVENT, opened);
    try {
      document.querySelector<HTMLButtonElement>('[data-h5-inbox-session="sess-1"]')!.click();
      expect(document.documentElement.dataset.pulseH5Tab).toBe('chat');
      expect(opened).toHaveBeenCalledOnce();
      document
        .querySelector<HTMLButtonElement>('[data-h5-chat-topbar] [data-h5-action="back-inbox"]')!
        .click();
      expect(document.documentElement.dataset.pulseH5Tab).toBe('inbox');
    } finally {
      window.removeEventListener(H5_OPEN_SESSION_EVENT, opened);
    }

    // Direct jump to workspace Canvas from group header
    document.querySelector<HTMLButtonElement>('[data-h5-inbox-canvas="ws-1"]')!.click();
    expect(document.documentElement.dataset.pulseH5Tab).toBe('canvas');
  });

  it('creates a new session from the New Session modal and hands off the initial prompt', async () => {
    const { api, newSession } = createInboxMockApi();
    unmount = mountMobileWebShell(api, session);
    await vi.waitFor(() => expect(document.querySelector('[data-h5-inbox-new]')).toBeTruthy());

    document.querySelector<HTMLButtonElement>('[data-h5-inbox-new]')!.click();
    await vi.waitFor(() =>
      expect(document.querySelector('[data-h5-new-session-modal]')).toBeTruthy(),
    );

    const textarea = document.querySelector<HTMLTextAreaElement>('[data-h5-new-prompt]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    setter.call(textarea, 'Ship the new H5 Inbox');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));

    const prompts: string[] = [];
    const onPrompt = (e: Event) => {
      const detail = (e as CustomEvent<{ prompt: string; accepted: boolean }>).detail;
      prompts.push(detail.prompt);
      detail.accepted = true;
    };
    window.addEventListener(H5_SEND_PROMPT_EVENT, onPrompt);
    try {
      document.querySelector<HTMLButtonElement>('[data-h5-new-submit]')!.click();
      await vi.waitFor(() => expect(newSession).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(document.documentElement.dataset.pulseH5Tab).toBe('chat'));
      await vi.waitFor(() => expect(prompts).toEqual(['Ship the new H5 Inbox']));
    } finally {
      window.removeEventListener(H5_SEND_PROMPT_EVENT, onPrompt);
    }
  });
});
