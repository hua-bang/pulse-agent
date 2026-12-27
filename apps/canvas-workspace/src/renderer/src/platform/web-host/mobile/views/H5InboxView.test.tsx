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

  it('lands on Conversation-First chat by default, and supports ?h5_tab=inbox with Device Sheet and session navigation', async () => {
    const { api } = createInboxMockApi();
    unmount = mountMobileWebShell(api, session);
    expect(document.documentElement.dataset.pulseH5Tab).toBe('chat');
    unmount();
    unmount = null;

    window.history.replaceState(null, '', '/?h5_tab=inbox');
    try {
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

      // Open session -> switches to Chat
      const opened = vi.fn();
      window.addEventListener(H5_OPEN_SESSION_EVENT, opened);
      try {
        document.querySelector<HTMLButtonElement>('[data-h5-inbox-session="sess-1"]')!.click();
        expect(document.documentElement.dataset.pulseH5Tab).toBe('chat');
        expect(opened).toHaveBeenCalledOnce();
      } finally {
        window.removeEventListener(H5_OPEN_SESSION_EVENT, opened);
      }
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('disables empty submit and hands off the initial prompt from New Session modal', async () => {
    window.history.replaceState(null, '', '/?h5_tab=inbox');
    try {
      const { api, newSession } = createInboxMockApi();
      unmount = mountMobileWebShell(api, session);
      await vi.waitFor(() => expect(document.querySelector('[data-h5-inbox-new]')).toBeTruthy());

      document.querySelector<HTMLButtonElement>('[data-h5-inbox-new]')!.click();
      await vi.waitFor(() =>
        expect(document.querySelector('[data-h5-new-session-modal]')).toBeTruthy(),
      );

      const submitBtn = document.querySelector<HTMLButtonElement>('[data-h5-new-submit]')!;
      expect(submitBtn.disabled).toBe(true);

      const textarea = document.querySelector<HTMLTextAreaElement>('[data-h5-new-prompt]')!;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(textarea, 'Ship the new H5 Conversation-First flow');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      await vi.waitFor(() => expect(submitBtn.disabled).toBe(false));

      const prompts: string[] = [];
      const onPrompt = (e: Event) => {
        const detail = (e as CustomEvent<{ prompt: string; accepted: boolean }>).detail;
        prompts.push(detail.prompt);
        detail.accepted = true;
      };
      window.addEventListener(H5_SEND_PROMPT_EVENT, onPrompt);
      try {
        submitBtn.click();
        await vi.waitFor(() => expect(newSession).toHaveBeenCalledOnce());
        await vi.waitFor(() => expect(document.documentElement.dataset.pulseH5Tab).toBe('chat'));
        await vi.waitFor(() => expect(prompts).toEqual(['Ship the new H5 Conversation-First flow']));
      } finally {
        window.removeEventListener(H5_SEND_PROMPT_EVENT, onPrompt);
      }
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('mounts unified H5DeviceSheet from drawer action with remove-device and unbind-primary controls', async () => {
    const { savePrimaryHost, upsertOwnedHost, readOwnedHosts, readPrimaryHost } = await import(
      '../../primaryHost'
    );
    const { mountH5DeviceSheet } = await import('./H5DeviceSheet');
    const reloadSpy = vi.fn();
    const originalReload = window.location.reload;
    Object.defineProperty(window.location, 'reload', { value: reloadSpy, configurable: true });
    window.localStorage.clear();
    try {
      savePrimaryHost({ endpoint: session.endpoint, token: session.token, label: 'Mac Studio' });
      upsertOwnedHost({ endpoint: 'https://vps-2.test', token: 'tok-2', label: 'Cloud VPS' });
      const toasts: string[] = [];

      mountH5DeviceSheet({
        session,
        onConnectDevice: vi.fn(),
        onToast: (msg) => toasts.push(msg),
      });

      expect(document.querySelector('[data-h5-devices-sheet]')).toBeTruthy();
      expect(document.documentElement.dataset.pulseH5Modal).toBe('true');

      const removeSecondary = document.querySelector<HTMLButtonElement>(
        '[data-h5-device-remove="https://vps-2.test"]',
      )!;
      expect(removeSecondary).toBeTruthy();
      removeSecondary.click();
      await vi.waitFor(() =>
        expect(readOwnedHosts().map((h) => h.endpoint)).toEqual([session.endpoint]),
      );
      expect(reloadSpy).not.toHaveBeenCalled();

      const unbindBtn = document.querySelector<HTMLButtonElement>('[data-drawer-unbind-primary]')!;
      expect(unbindBtn).toBeTruthy();
      unbindBtn.click();
      await vi.waitFor(() => expect(readPrimaryHost()).toBeNull());
      expect(reloadSpy).toHaveBeenCalledOnce();
      expect(toasts.length).toBeGreaterThanOrEqual(2);
      expect(document.documentElement.dataset.pulseH5Modal).toBeUndefined();
    } finally {
      Object.defineProperty(window.location, 'reload', { value: originalReload, configurable: true });
      window.localStorage.clear();
    }
  });
});
