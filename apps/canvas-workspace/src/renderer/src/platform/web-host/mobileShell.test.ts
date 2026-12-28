// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanvasWorkspaceApi } from '../../../../shared/api/workspace-api';
import { onOpenWorkerTerminal } from '../../shared/workerTerminalEvents';
import { mountMobileWebShell } from './mobileShell';
import { createWorkspaceSwitch } from './mobile/workspaceSwitch';
import { writePendingWebNav } from './webWorkspaceList';
import {
  H5_CANVAS_ZOOM_EVENT,
  H5_CHAT_HEADER_CHANGE,
  H5_ASK_NODE_EVENT,
  H5_COMPOSER_READY_EVENT,
  H5_EXIT_GLOBAL_CHAT_EVENT,
  H5_OPEN_GLOBAL_CHAT_EVENT,
  H5_OPEN_SESSION_EVENT,
  H5_SELECT_WORKSPACE_EVENT,
  WEB_HOST_WORKSPACES_KEY,
  type H5WorkspaceSelection,
  type WebHostAuthSession,
} from './types';

const emptyCanvas = () => ({
  nodes: [],
  edges: [],
  transform: { x: 0, y: 0, scale: 1 },
  savedAt: new Date(0).toISOString(),
});

function createMockApi(): CanvasWorkspaceApi {
  const canvasData = {
    version: 1,
    nodes: [
      { id: 'f1', type: 'frame', title: 'Sprint', x: 0, y: 0, width: 500, height: 500, data: {} },
      {
        id: 'n1',
        type: 'text',
        title: 'Architecture',
        x: 50,
        y: 50,
        width: 300,
        height: 200,
        data: { content: 'Design notes' },
      },
      {
        id: 'n2',
        type: 'image',
        title: 'Diagram',
        x: 600,
        y: 50,
        width: 300,
        height: 200,
        data: { filePath: 'pulse-remote:///ws-1/assets/a.png' },
      },
      {
        id: 'n3',
        type: 'mindmap',
        title: 'Roadmap',
        x: 100,
        y: 120,
        width: 400,
        height: 300,
        data: { root: { id: 'r1', text: 'Roadmap', children: [{ id: 'c1', text: 'Q1' }] } },
      },
    ],
    edges: [],
  };

  return {
    store: {
      load: vi.fn(async (id: string) => {
        if (id === '__workspaces__') {
          return {
            ok: true,
            data: {
              workspaces: [
                { id: 'ws-1', name: 'Main' },
                { id: 'ws-2', name: 'Second' },
              ],
              activeId: 'ws-1',
            },
          };
        }
        return { ok: true, data: canvasData };
      }),
      save: vi.fn(async (_id: string, next: typeof canvasData) => {
        if (next && Array.isArray(next.nodes)) {
          canvasData.nodes = next.nodes;
          canvasData.edges = next.edges ?? [];
        }
        return { ok: true };
      }),
      onExternalUpdate: vi.fn(() => () => {}),
    },
    pty: {
      getScrollback: vi.fn(async () => ({ ok: true, text: '$ npm test\nAll green!' })),
    },
    remoteVps: {
      getPresence: vi.fn(async () => ({ ok: true, peers: [{ clientId: 'c1', name: 'Alice' }] })),
    },
  } as unknown as CanvasWorkspaceApi;
}

const session: WebHostAuthSession = {
  endpoint: 'https://vps.example.test',
  token: 'tok',
  role: 'admin',
  clientId: 'c1',
  senderName: 'Alice',
};

describe('mountMobileWebShell', () => {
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
    window.localStorage.removeItem(WEB_HOST_WORKSPACES_KEY);
    vi.unstubAllGlobals();
    unmount?.();
    unmount = null;
    document.body.innerHTML = '';
  });

  it.each(['ws-2', 'missing'])(
    'reconciles URL workspace %s with the active project',
    async (id) => {
      vi.stubGlobal('innerWidth', 390);
      const original = location.href;
      document.documentElement.dataset.pulseWeb = 'true';
      const api = createMockApi();
      try {
        history.replaceState(null, '', `/?h5_ws=${id}&h5_tab=cards&h5_scope=global`);
        unmount = mountMobileWebShell(api, session);
        if (id === 'ws-2') {
          await vi.waitFor(() =>
            expect(api.store.save).toHaveBeenCalledWith('__workspaces__', { activeId: id }),
          );
        } else {
          await vi.waitFor(() => expect(api.store.load).toHaveBeenCalledWith('ws-1'));
          expect(api.store.save).not.toHaveBeenCalled();
        }
        expect(new URL(location.href).searchParams.get('h5_ws')).toBe(
          id === 'missing' ? 'ws-1' : id,
        );
        expect(document.documentElement.dataset.pulseH5Global).toBe('true');
      } finally {
        delete document.documentElement.dataset.pulseWeb;
        history.replaceState(null, '', original);
      }
    },
  );

  it.each([
    ['admin', ' pty-42 ', true],
    ['collaborator', 'pty-42', true],
    ['viewer', 'pty-42', false],
    ['admin', '   ', false],
  ] as const)(
    'opens the original Agent terminal only when allowed (%s, "%s")',
    async (role, sessionId, opens) => {
      vi.stubGlobal('innerWidth', 390);
      const api = createMockApi();
      const node = {
        id: 'agent-1',
        type: 'agent',
        title: 'AGY',
        x: 0,
        y: 0,
        width: 300,
        height: 200,
        data: {
          sessionId,
          agentType: 'agy',
          cwd: '/work',
          cliSessionId: 'cli',
          inlinePrompt: 'once',
        },
      };
      await api.store.save('ws-1', { nodes: [node], edges: [] });
      const open = vi.fn();
      const dispose = onOpenWorkerTerminal(open);
      try {
        unmount = mountMobileWebShell(api, { ...session, role });
        await vi.waitFor(() =>
          expect(document.querySelector('[data-h5-node="agent-1"]')).toBeTruthy(),
        );
        document.querySelector<HTMLButtonElement>('[data-h5-tab="cards"]')!.click();
        document.querySelector<HTMLButtonElement>('[data-filter-value="agent"]')!.click();
        document.querySelector<HTMLButtonElement>('[data-h5-node="agent-1"]')!.click();
        expect(document.documentElement.dataset.pulseH5Tab).toBe('cards');
        expect(
          document.querySelector('[data-h5-view="reader"]')?.classList.contains('is-open'),
        ).toBe(!opens);
        expect(open).toHaveBeenCalledTimes(opens ? 1 : 0);
        if (opens) {
          expect(open).toHaveBeenCalledWith({
            dispatchId: 'agent-1',
            ptySessionId: 'pty-42',
            workspaceId: 'ws-1',
            agentType: 'agy',
            title: 'AGY',
            cwd: '/work',
            cliSessionId: 'cli',
            initialPrompt: 'once',
            attachMode: 'attach',
            isCanvasAgentNode: true,
          });
        }
        if (!opens) {
          const editBtn = document.querySelector<HTMLButtonElement>(
            '[data-h5-action="toggle-edit"]',
          );
          expect(!editBtn || editBtn.hidden).toBe(true);
          expect(document.querySelector('[data-h5-reader-body]')?.textContent).not.toContain(
            'No text content',
          );
        }
      } finally {
        dispose();
      }
    },
  );

  it('opens the original Agent terminal directly on single tap in Canvas', async () => {
    vi.stubGlobal('innerWidth', 390);
    const api = createMockApi();
    const node = {
      id: 'agent-canvas',
      type: 'agent',
      title: 'Coding Agent',
      x: 0,
      y: 0,
      width: 360,
      height: 260,
      data: { sessionId: 'pty-canvas-1', agentType: 'agy', cwd: '/work/wayzao' },
    };
    await api.store.save('ws-1', { nodes: [node], edges: [] });
    const canvasNodeEl = document.createElement('div');
    canvasNodeEl.className = 'canvas-node';
    canvasNodeEl.dataset.nodeId = 'agent-canvas';
    document.body.append(canvasNodeEl);
    const open = vi.fn();
    const dispose = onOpenWorkerTerminal(open);
    try {
      unmount = mountMobileWebShell(api, { ...session, role: 'admin' });
      await vi.waitFor(() =>
        expect(document.querySelector('[data-h5-node="agent-canvas"]')).toBeTruthy(),
      );
      document.querySelector<HTMLButtonElement>('[data-h5-tab="canvas"]')!.click();
      canvasNodeEl.click();
      expect(document.querySelector('#pulse-h5-node-sheet-backdrop')).toBeNull();
      expect(open).toHaveBeenCalledTimes(1);
      expect(open).toHaveBeenCalledWith({
        dispatchId: 'agent-canvas',
        ptySessionId: 'pty-canvas-1',
        workspaceId: 'ws-1',
        agentType: 'agy',
        title: 'Coding Agent',
        cwd: '/work/wayzao',
        attachMode: 'attach',
        isCanvasAgentNode: true,
      });
      expect(document.querySelector('[data-h5-view="reader"]')?.classList.contains('is-open')).toBe(
        false,
      );
    } finally {
      dispose();
      canvasNodeEl.remove();
    }
  });

  it('enters fullscreen directly on single tap in Canvas for text nodes and opens sheet via fullscreen actions event', async () => {
    vi.stubGlobal('innerWidth', 390);
    const api = createMockApi();
    const node = {
      id: 'note-fs',
      type: 'text',
      title: 'Architecture Note',
      x: 0,
      y: 0,
      width: 320,
      height: 220,
      data: { content: '# Plan\n- Ship fullscreen', textColor: '', backgroundColor: '' },
    };
    await api.store.save('ws-1', { nodes: [node], edges: [] });
    const canvasNodeEl = document.createElement('div');
    canvasNodeEl.className = 'canvas-node';
    canvasNodeEl.dataset.nodeId = 'note-fs';
    document.body.append(canvasNodeEl);
    const onFs = vi.fn();
    window.addEventListener('pulse-h5-fullscreen-node', onFs);
    try {
      unmount = mountMobileWebShell(api, { ...session, role: 'admin' });
      await vi.waitFor(() =>
        expect(document.querySelector('[data-h5-node="note-fs"]')).toBeTruthy(),
      );
      document.querySelector<HTMLButtonElement>('[data-h5-tab="canvas"]')!.click();
      canvasNodeEl.click();
      expect(document.querySelector('#pulse-h5-node-sheet-backdrop')).toBeNull();
      expect(onFs).toHaveBeenCalledTimes(1);
      expect((onFs.mock.calls[0][0] as CustomEvent).detail).toEqual({
        workspaceId: 'ws-1',
        nodeId: 'note-fs',
      });
      window.dispatchEvent(
        new CustomEvent('pulse-h5-open-node-sheet', {
          detail: { workspaceId: 'ws-1', nodeId: 'note-fs' },
        }),
      );
      expect(document.querySelector('#pulse-h5-node-sheet-backdrop')).toBeTruthy();
      document.querySelector<HTMLButtonElement>('[data-ns-close]')?.click();
    } finally {
      window.removeEventListener('pulse-h5-fullscreen-node', onFs);
      canvasNodeEl.remove();
    }
  });

  it('opens a recent session in its owner after partial failure without changing the canvas', async () => {
    vi.stubGlobal('innerWidth', 390);
    const api = createMockApi();
    let offline = true;
    const listSessions = vi.fn(async ({ scope }) => {
      if (scope.workspaceId === 'ws-2' && offline) return { ok: false };
      return {
        ok: true,
        sessions: [
          {
            sessionId: 'same',
            title: scope.workspaceId === 'ws-2' ? '<Review>' : 'Other',
            preview: 'Status @[node:private-id|Plan] @[node:cut-off',
            messageCount: 1,
            date: '2026-01-01',
            isCurrent: true,
            updatedAt: scope.workspaceId === 'ws-2' ? 2 : 1,
          },
        ],
      };
    });
    Object.assign(api, { agent: { listSessions } });
    const origUrl = location.href;
    history.replaceState(null, '', '/?h5_tab=chat&h5_scope=global');
    try {
      unmount = mountMobileWebShell(api, session);
      await vi.waitFor(() => expect(api.store.load).toHaveBeenCalledWith('ws-1'));
      const click = (selector: string) =>
        document.querySelector<HTMLButtonElement>(selector)!.click();
      click('[data-h5-chat-topbar] [data-h5-action="open-drawer"]');
      const search = document.querySelector<HTMLInputElement>('.pulse-h5-drawer-search')!;
      search.value = ' sEcOnD ';
      search.dispatchEvent(new Event('input'));
      await vi.waitFor(() =>
        expect(document.querySelector('.pulse-h5-recent')?.textContent).toContain('重试'),
      );
      expect(document.querySelector('[data-drawer-ws="ws-1"]')?.parentElement?.hidden).toBe(true);
      offline = false;
      click('.pulse-h5-recent button');
      await vi.waitFor(() =>
        expect(document.querySelector('.pulse-h5-recent-row')?.textContent).toContain('<Review>'),
      );
      expect(document.querySelector('.pulse-h5-recent-row')?.textContent).toContain(
        'Status Plan …',
      );
      expect(document.querySelector('.pulse-h5-recent-row')?.textContent).not.toContain(
        'private-id',
      );
      expect(search.value).toBe(' sEcOnD ');
      expect(listSessions).toHaveBeenCalledTimes(4);
      search.value = 'status';
      search.dispatchEvent(new Event('input'));
      expect(document.querySelectorAll('.pulse-h5-recent-row')).toHaveLength(3);
      const opened = vi.fn();
      window.addEventListener(H5_OPEN_SESSION_EVENT, opened);
      try {
        click('.pulse-h5-recent-row');
        click('.pulse-h5-recent-row');
        expect(opened).toHaveBeenCalledOnce();
        const detail = { workspaceId: 'ws-2', sessionId: 'same' };
        expect(opened.mock.calls[0][0].detail).toEqual(detail);
        window.dispatchEvent(
          new CustomEvent('pulse-h5-session-resolved', {
            detail: { ...detail, workspaceId: 'ws-1' },
          }),
        );
        expect(document.documentElement.dataset.pulseH5Modal).toBe('true');
        window.dispatchEvent(new CustomEvent('pulse-h5-session-resolved', { detail }));
        await vi.waitFor(() => expect(search.isConnected).toBe(false));
        expect(api.store.save).not.toHaveBeenCalled();
      } finally {
        window.removeEventListener(H5_OPEN_SESSION_EVENT, opened);
      }
    } finally {
      history.replaceState(null, '', origUrl);
    }
  });

  it.each(['failure', 'slow'] as const)(
    'keeps search and retries the exact session after %s',
    async (outcome) => {
      const api = createMockApi();
      const listSessions = vi.fn(async () => ({
        ok: true,
        sessions: [{ sessionId: 'thread', messageCount: 1, title: 'Planning', date: '2026-01-01' }],
      }));
      Object.assign(api, { agent: { listSessions } });
      const origUrl = location.href;
      history.replaceState(null, '', '/?h5_tab=chat&h5_scope=global');
      try {
        unmount = mountMobileWebShell(api, session);
        await vi.waitFor(() => expect(api.store.load).toHaveBeenCalledWith('ws-1'));
        document.querySelector<HTMLButtonElement>('[data-h5-action="open-drawer"]')!.click();
        const search = document.querySelector<HTMLInputElement>('.pulse-h5-drawer-search')!;
        search.value = 'Second';
        search.dispatchEvent(new Event('input'));
        await vi.waitFor(() => expect(document.querySelector('.pulse-h5-recent-row')).toBeTruthy());
        const opened = vi.fn();
        window.addEventListener(H5_OPEN_SESSION_EVENT, opened);
        vi.useFakeTimers();
        try {
          document.querySelector<HTMLButtonElement>('.pulse-h5-recent-row')!.click();
          const status = document.querySelector<HTMLElement>('.pulse-h5-recent-status')!;
          const detail = { workspaceId: 'ws-2', sessionId: 'thread' };
          expect(status.textContent).toBe('正在打开会话…');
          expect(status.querySelector('button')).toBeNull();
          if (outcome === 'failure') {
            window.dispatchEvent(new CustomEvent('pulse-h5-session-failed', { detail }));
            expect(status.textContent).toContain('无法打开会话');
            window.dispatchEvent(new CustomEvent('pulse-h5-session-resolved', { detail }));
            expect(document.documentElement.dataset.pulseH5Modal).toBe('true');
          } else {
            vi.advanceTimersByTime(2000);
            expect(status.textContent).toContain('仍在打开会话');
          }
          expect(search.value).toBe('Second');
          const retry = status.querySelector('button')!;
          expect(retry.textContent).toBe('重试');
          retry.click();
          expect(status.textContent).toBe('正在打开会话…');
          expect(search.value).toBe('Second');
          expect(opened.mock.calls.map(([event]) => event.detail)).toEqual([
            { workspaceId: 'ws-2', sessionId: 'thread' },
            { workspaceId: 'ws-2', sessionId: 'thread' },
          ]);
          window.dispatchEvent(new CustomEvent('pulse-h5-session-resolved', { detail }));
          vi.advanceTimersByTime(3000);
          expect(search.isConnected).toBe(false);
          expect(status.textContent).toBe('');
        } finally {
          vi.useRealTimers();
          window.removeEventListener(H5_OPEN_SESSION_EVENT, opened);
        }
      } finally {
        history.replaceState(null, '', origUrl);
      }
    },
  );

  it('ignores late results after choosing another workspace or changing the search', async () => {
    const api = createMockApi();
    Object.assign(api, {
      agent: {
        listSessions: async () => ({
          ok: true,
          sessions: [{ sessionId: 'same', title: 'Plan', messageCount: 1, date: '2026-01-01' }],
        }),
      },
    });
    const origUrl = location.href;
    history.replaceState(null, '', '/?h5_tab=chat&h5_scope=global');
    try {
      unmount = mountMobileWebShell(api, session);
      await vi.waitFor(() => expect(api.store.load).toHaveBeenCalledWith('ws-1'));
      document.querySelector<HTMLButtonElement>('[data-h5-action="open-drawer"]')!.click();
      const search = document.querySelector<HTMLInputElement>('.pulse-h5-drawer-search')!;
      const status = document.querySelector<HTMLElement>('.pulse-h5-recent-status')!;
      await vi.waitFor(() =>
        expect(document.querySelectorAll('.pulse-h5-recent-row')).toHaveLength(3),
      );
      const rows = Array.from(document.querySelectorAll<HTMLButtonElement>('.pulse-h5-recent-row'));
      const main = rows.find((row) => row.textContent?.includes('Main'))!;
      const second = rows.find((row) => row.textContent?.includes('Second'))!;
      const inform = (result: string, workspaceId: string, sessionId = 'same') => {
        window.dispatchEvent(
          new CustomEvent('pulse-h5-session-' + result, { detail: { workspaceId, sessionId } }),
        );
      };
      vi.useFakeTimers();
      try {
        main.click();
        vi.advanceTimersByTime(2000);
        second.click();
        inform('failed', 'ws-1');
        inform('resolved', 'ws-1');
        inform('failed', 'ws-2', 'other');
        expect(status.textContent).toBe('正在打开会话…');
        search.value = 'Main';
        search.dispatchEvent(new Event('input'));
        inform('failed', 'ws-2');
        inform('resolved', 'ws-2');
        vi.advanceTimersByTime(2500);
        expect(status.textContent).toBe('');
        expect(search.isConnected).toBe(true);
        document.querySelector<HTMLButtonElement>('.pulse-h5-recent-row')!.click();
        vi.advanceTimersByTime(2500);
        inform('resolved', 'ws-1');
        vi.advanceTimersByTime(300);
        expect(search.isConnected).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    } finally {
      history.replaceState(null, '', origUrl);
    }
  });

  it.each(['viewer', 'collaborator'] as const)(
    'limits drawer queries for a scoped %s',
    async (role) => {
      const api = createMockApi();
      const listSessions = vi.fn(async () => ({ ok: true, sessions: [] }));
      Object.assign(api, { agent: { listSessions } });
      const origUrl = location.href;
      history.replaceState(null, '', '/?h5_tab=chat&h5_scope=global');
      try {
        unmount = mountMobileWebShell(api, { ...session, role, workspaceId: 'ws-1' });
        await vi.waitFor(() => expect(api.store.load).toHaveBeenCalledWith('ws-1'));
        document.querySelector<HTMLButtonElement>('[data-h5-action="open-drawer"]')!.click();
        expect(document.querySelector('[data-drawer-ws="ws-2"]')).toBeNull();
        expect(document.querySelector('[data-drawer-remove-ws]')).toBeNull();
        expect(listSessions).toHaveBeenCalledTimes(role === 'viewer' ? 0 : 2);
        expect(listSessions).not.toHaveBeenCalledWith({
          scope: { kind: 'workspace', workspaceId: 'ws-2' },
        });
      } finally {
        history.replaceState(null, '', origUrl);
      }
    },
  );

  it('isolates a failed selection, cancels stale reads and commits only a successful retry', async () => {
    const api = createMockApi();
    let release!: () => void;
    const previewWorkspace = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      )
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ nodes: [{ id: 'stale-preview' }], edges: [] });
    unmount = mountMobileWebShell({ ...api, previewWorkspace }, session);
    const click = (selector: string) =>
      document.querySelector<HTMLButtonElement>(selector)!.click();
    const select = () => {
      click('[data-h5-chat-topbar] [data-h5-action="open-drawer"]');
      const query = document.querySelector<HTMLInputElement>('.pulse-h5-drawer-search')!;
      query.value = 'Second';
      query.dispatchEvent(new Event('input'));
      click('[data-drawer-ws="ws-2"]');
    };
    click('[data-h5-tab="cards"]');
    await vi.waitFor(() => expect(document.querySelector('[data-h5-node]')).toBeTruthy());
    expect(document.querySelector('[data-h5-running-pill]')).toBeNull();
    const search = document.querySelector<HTMLInputElement>('#pulse-h5-search')!;
    search.value = 'Design';
    search.dispatchEvent(new Event('input'));
    select();
    click('dialog button:last-child');
    select();
    release();
    await vi.waitFor(() =>
      expect(document.querySelector('dialog[open]')?.textContent).toContain('无法加载Second'),
    );
    expect(api.store.save).not.toHaveBeenCalled();
    expect(document.querySelector('[data-h5-chat-scope-label]')?.textContent).toBe('Main');
    expect(search.value).toBe('Design');
    expect(document.querySelector<HTMLInputElement>('.pulse-h5-drawer-search')?.value).toBe(
      'Second',
    );
    vi.mocked(api.store.load).mockResolvedValueOnce({ ok: true, data: emptyCanvas() });
    click('dialog button');
    await vi.waitFor(() =>
      expect(document.querySelector('[data-h5-chat-scope-label]')?.textContent).toBe('Second'),
    );
    expect(search.value).toBe('');
    expect(document.querySelector('[data-h5-node]')).toBeNull();
    expect(api.store.save).toHaveBeenCalledTimes(1);
  });

  it.each(['load', 'manifest', 'activation'])(
    'keeps the original project after successful preview and failed %s',
    async (stage) => {
      const api = createMockApi();
      const previewWorkspace = vi.fn(async () => null);
      unmount = mountMobileWebShell({ ...api, previewWorkspace }, session);
      const click = (selector: string) =>
        document.querySelector<HTMLButtonElement>(selector)!.click();
      click('[data-h5-tab="cards"]');
      await vi.waitFor(() => expect(document.querySelector('[data-h5-node="n1"]')).toBeTruthy());
      const loaded = emptyCanvas();
      vi.mocked(api.store.load).mockResolvedValueOnce(
        stage === 'load'
          ? { ok: false, error: 'offline', data: loaded }
          : { ok: true, data: loaded },
      );
      if (stage === 'manifest')
        vi.mocked(api.store.save).mockResolvedValueOnce({ ok: false, error: 'denied' });
      if (stage === 'activation')
        window.removeEventListener(H5_SELECT_WORKSPACE_EVENT, confirmSelection);
      click('[data-h5-chat-topbar] [data-h5-action="open-drawer"]');
      click('[data-drawer-ws="ws-2"]');
      await vi.waitFor(() =>
        expect(document.querySelector('dialog[open]')?.textContent).toContain('无法加载Second'),
      );
      expect(previewWorkspace).toHaveBeenCalledWith('ws-2');
      expect(api.store.load).toHaveBeenCalledWith('ws-2');
      expect(document.querySelector('[data-h5-chat-scope-label]')?.textContent).toBe('Main');
      click('[data-h5-action="quick-create"]');
      expect(document.querySelector('#pulse-h5-create-form')).toBeNull();
      click('dialog button:last-child');
      expect(document.querySelector('[data-h5-node="n1"]')).toBeTruthy();
      expect(vi.mocked(api.store.save).mock.calls.every(([key]) => key === '__workspaces__')).toBe(
        true,
      );
      if (stage === 'activation')
        expect(api.store.save).toHaveBeenLastCalledWith('__workspaces__', { activeId: 'ws-1' });
    },
  );

  it.each(['load', 'manifest'])(
    'discards a late %s after preview and keeps only the last selection writable',
    async (stage) => {
      const api = createMockApi();
      const commit = vi.fn();
      let owner = 'ws-1';
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const previewWorkspace = vi.fn(async () => null);
      vi.mocked(api.store.load).mockImplementation(async (id) => {
        if (id === 'ws-2' && stage === 'load') await gate;
        return { ok: true, data: { ...emptyCanvas(), revision: id === 'ws-3' ? 3 : 2 } };
      });
      vi.mocked(api.store.save).mockImplementation(async (_key, value) => {
        if ((value as { activeId?: string }).activeId === 'ws-2' && stage === 'manifest')
          await gate;
        return { ok: true };
      });
      const navigation = createWorkspaceSwitch(
        { ...api, previewWorkspace },
        document.body,
        (id) => id,
        () => owner,
        (id, data) => {
          owner = id;
          commit(id, data);
        },
      );
      const stale = navigation.forWrite();
      const second = navigation.select('ws-2');
      await vi.waitFor(() =>
        expect(stage === 'load' ? api.store.load : api.store.save).toHaveBeenCalled(),
      );
      const third = navigation.select('ws-3');
      if (stage === 'load') await third;
      release();
      await Promise.all([second, third]);
      expect(commit).toHaveBeenCalledTimes(1);
      expect(commit).toHaveBeenCalledWith('ws-3', expect.objectContaining({ revision: 3 }));
      expect(api.store.save).toHaveBeenLastCalledWith('__workspaces__', { activeId: 'ws-3' });
      expect((await stale.store.save('ws-1', {})).ok).toBe(false);
      expect((await navigation.forWrite().store.save('ws-2', {})).ok).toBe(false);
      expect((await navigation.forWrite().store.save('ws-3', {})).ok).toBe(true);
      navigation.close();
    },
  );

  it('keeps a single selected tab and returns to the same reader without reopening the chat', async () => {
    vi.stubGlobal('innerWidth', 320);
    unmount = mountMobileWebShell(createMockApi(), session);
    const today = document.querySelector<HTMLButtonElement>('[data-h5-today-tab]')!;
    const panel = document.querySelector<HTMLElement>('[data-h5-view="duty"]')!;
    const tab = (id: string) => document.querySelector<HTMLButtonElement>(`[data-h5-tab="${id}"]`)!;
    const check = (selectedTab: string, isToday = false) => {
      expect(panel.hidden).toBe(!isToday);
      if (isToday) expect(today.getAttribute('aria-current')).toBe('page');
      else expect(document.documentElement.dataset.pulseH5Tab).toBe(selectedTab);
    };
    tab('chat').click();
    check('chat');
    expect(document.querySelectorAll('[data-h5-today-tab]')).toHaveLength(1);
    expect(today.closest('[data-h5-chat-topbar]')).toBeTruthy();
    today.click();
    check('chat', true);
    tab('cards').click();
    check('cards');
    await vi.waitFor(() => expect(document.querySelector('[data-h5-node="n1"]')).toBeTruthy());
    document.querySelector<HTMLButtonElement>('[data-h5-node="n1"]')!.click();
    const reader = document.querySelector<HTMLElement>('[data-h5-reader-body]')!;
    reader.scrollTop = 91;
    today.click();
    check('cards', true);
    tab('cards').click();
    check('cards');
    expect(reader.scrollTop).toBe(91);
    expect(reader.parentElement?.classList.contains('is-open')).toBe(true);
    today.click();
    tab('canvas').click();
    check('canvas');
    today.click();
    document.querySelector<HTMLButtonElement>('[data-h5-action="close-today"]')!.click();
    check('canvas');
    today.click();
    tab('chat').click();
    check('chat');
  });

  it('counts only live requests, ignoring running sessions and inbox items, and clears on refresh', async () => {
    vi.stubGlobal('innerWidth', 390);
    const background = { workspaceId: 'ws-1', sessionId: 'build', runId: 'r1', title: 'Build' };
    const approval = {
      ...background,
      sessionId: 'same',
      runId: 'r2',
      requestId: 'a',
      kind: 'approval',
    };
    const reply = {
      ...approval,
      workspaceId: 'ws-2',
      runId: 'r3',
      requestId: 'b',
      kind: 'clarification',
    };
    const items = [
      { id: 'i', bucket: 'needs-you', title: 'Inbox', summary: 'A reminder', createdAt: 1 },
    ];
    let attention = [background, approval, reply, reply];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ ok: true, items, attention })),
    );
    unmount = mountMobileWebShell(createMockApi(), session);
    const today = document.querySelector<HTMLButtonElement>('[data-h5-today-tab]')!;
    const badge = today.querySelector<HTMLElement>('[data-h5-today-badge]')!;
    await vi.waitFor(() => expect(badge.textContent).toBe('2'));
    expect(badge.hidden).toBe(false);
    today.click();
    expect(document.querySelectorAll('.pulse-h5-attention button')).toHaveLength(3);
    attention = [background, reply];
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => expect(badge.textContent).toBe('1'));
    attention = [background];
    document.querySelector<HTMLButtonElement>('[data-h5-action="duty-refresh"]')!.click();
    await vi.waitFor(() => expect(badge.hidden).toBe(true));
    expect(badge.textContent).toBe('');
    expect(today.getAttribute('aria-current')).toBe('page');
    expect(document.querySelector('.pulse-h5-attention')?.textContent).toContain('Build');
    expect(document.querySelector('[data-h5-duty-body]')?.textContent).toContain('Inbox');
  });

  it('ignores a task validation response after switching away from Today', async () => {
    vi.stubGlobal('innerWidth', 390);
    const run = {
      workspaceId: 'ws-2',
      sessionId: 's2',
      runId: 'r',
      title: 'Review',
      requestId: 'a',
    };
    const response = () => Response.json({ ok: true, attention: [run], items: [] });
    const fetch = vi.fn(async () => response());
    vi.stubGlobal('fetch', fetch);
    unmount = mountMobileWebShell(createMockApi(), session);
    await vi.waitFor(() =>
      expect(document.querySelector('[data-h5-today-badge]:not([hidden])')).toBeTruthy(),
    );
    document.querySelector<HTMLButtonElement>('[data-h5-today-tab]')!.click();
    await vi.waitFor(() =>
      expect(document.querySelector('.pulse-h5-attention button')).toBeTruthy(),
    );
    let release!: (value: Response) => void;
    fetch.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    const opened = vi.fn();
    window.addEventListener(H5_OPEN_SESSION_EVENT, opened);
    try {
      document.querySelector<HTMLButtonElement>('.pulse-h5-attention button')!.click();
      document.querySelector<HTMLButtonElement>('[data-h5-tab="canvas"]')!.click();
      release(response());
      await vi.waitFor(() =>
        expect(document.querySelector('.pulse-h5-attention[aria-busy]')).toBeNull(),
      );
      expect(opened).not.toHaveBeenCalled();
      expect(document.documentElement.dataset.pulseH5Tab).toBe('canvas');
    } finally {
      window.removeEventListener(H5_OPEN_SESSION_EVENT, opened);
    }
  });

  it('opens the exact waiting session across projects and restores the reader and draft', async () => {
    vi.stubGlobal('innerWidth', 320);
    const run = {
      workspaceId: 'ws-2',
      sessionId: 'session-b',
      runId: 'run-b',
      title: 'Review',
      requestId: 'ask',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ ok: true, items: [], attention: [run] })),
    );
    const api = createMockApi();
    const open = vi.fn();
    window.addEventListener(H5_OPEN_SESSION_EVENT, open, { once: true });
    unmount = mountMobileWebShell(api, session);
    const click = (selector: string) =>
      document.querySelector<HTMLButtonElement>(selector)!.click();
    click('[data-h5-tab="cards"]');
    await vi.waitFor(() =>
      expect(document.querySelector('[data-h5-today-badge]:not([hidden])')).toBeTruthy(),
    );
    click('[data-h5-node="n1"]');
    click('[data-h5-action="toggle-edit"]');
    const reader = document.querySelector<HTMLElement>('[data-h5-reader-body]')!;
    const draft = reader.querySelector<HTMLTextAreaElement>('textarea')!;
    draft.value = 'unfinished';
    reader.scrollTop = 42;
    click('[data-h5-today-tab]');
    expect(open).not.toHaveBeenCalled();
    click('.pulse-h5-attention button');
    await vi.waitFor(() =>
      expect(open).toHaveBeenCalledWith(
        expect.objectContaining({
          detail: { workspaceId: 'ws-2', sessionId: 'session-b' },
        }),
      ),
    );
    expect(document.documentElement.dataset.pulseH5Global).toBe('true');
    expect(
      document.querySelector('[data-h5-chat-topbar] .pulse-h5-task-info strong')?.textContent,
    ).toBe('Second');
    reader.scrollTop = 0;
    click('.pulse-h5-return');
    expect(document.querySelector('[data-h5-view="reader"].is-open')).toBeTruthy();
    expect(reader.scrollTop).toBe(42);
    expect(reader.querySelector('textarea')?.value).toBe('unfinished');
    expect(api.store.save).not.toHaveBeenCalled();
  });

  it('cycles waiting sessions without losing the origin and refuses a replaced request', async () => {
    vi.stubGlobal('innerWidth', 320);
    const queue = ['one', 'two', 'three'].map((title, index) => ({
      workspaceId: index === 1 ? 'ws-2' : 'ws-1',
      sessionId: title,
      runId: title,
      title,
      requestId: title,
      kind: 'approval',
    }));
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ ok: true, items: [], attention: queue })),
    );
    const opened: string[] = [];
    const record = (event: Event) => opened.push((event as CustomEvent).detail.sessionId);
    window.addEventListener(H5_OPEN_SESSION_EVENT, record);
    const click = (selector: string) =>
      document.querySelector<HTMLButtonElement>(selector)!.click();
    try {
      unmount = mountMobileWebShell(createMockApi(), session);
      click('[data-h5-tab="cards"]');
      await vi.waitFor(() =>
        expect(document.querySelector('[data-h5-today-badge]')?.textContent).toBe('3'),
      );
      expect(document.querySelector('[data-h5-today-tab].has-request')).toBeNull();
      click('[data-h5-today-tab]');
      click('.pulse-h5-attention button');
      await vi.waitFor(() => expect(opened).toEqual(['one']));
      click('[data-h5-next]');
      await vi.waitFor(() => expect(opened).toEqual(['one', 'two']));
      expect(document.querySelector('[data-h5-next]')?.textContent).toContain('three');
      queue[2].requestId = 'replacement';
      click('[data-h5-next]');
      await vi.waitFor(() =>
        expect(document.querySelector('[data-h5-view="duty"].is-open')).toBeTruthy(),
      );
      expect(opened).toEqual(['one', 'two']);
      expect(document.querySelector('.pulse-h5-attention [aria-current]')?.textContent).toContain(
        'two',
      );
      click('[data-h5-action="close-today"]');
      click('.pulse-h5-keyboard-back');
      expect(document.documentElement.dataset.pulseH5Tab).toBe('cards');
    } finally {
      window.removeEventListener(H5_OPEN_SESSION_EVENT, record);
    }
  });

  it('opens only an unambiguous reader result on Enter outside IME composition', async () => {
    vi.stubGlobal('innerWidth', 320);
    unmount = mountMobileWebShell(createMockApi(), { ...session, role: 'viewer' });
    document.querySelector<HTMLButtonElement>('[data-h5-tab="cards"]')!.click();
    await vi.waitFor(() => expect(document.querySelector('[data-h5-node="n1"]')).toBeTruthy());
    expect(document.querySelector('.pulse-h5-priority')).toBeNull();
    const search = document.querySelector<HTMLInputElement>('#pulse-h5-search')!;
    const enter = (isComposing = false) =>
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing }));
    search.value = 'a';
    enter();
    expect(document.querySelector('.pulse-h5-reader-overlay.is-open')).toBeNull();
    search.value = 'Architecture';
    search.dispatchEvent(new Event('input'));
    enter(true);
    expect(document.querySelector('.pulse-h5-reader-overlay.is-open')).toBeNull();
    enter();
    expect(document.querySelector('.is-open .pulse-h5-reader-title')?.textContent).toBe(
      'Architecture',
    );
    expect(search.value).toBe('Architecture');
  });

  it('orders requests before runs, rechecks expired targets and reports unknown coverage', async ({
    onTestFinished,
  }) => {
    const lang = document.documentElement.lang;
    document.documentElement.lang = 'zh-CN';
    onTestFinished(() => {
      document.documentElement.lang = lang;
    });
    vi.stubGlobal('innerWidth', 390);
    const running = { workspaceId: 'ws-1', sessionId: 'same', runId: 'a', title: 'Working' };
    const waiting = {
      ...running,
      workspaceId: '__global_chat__',
      runId: 'b',
      requestId: 'ask',
      title: 'Review',
    };
    let rows: unknown = [running, waiting];
    const fetch = vi.fn(async () => Response.json({ ok: true, attention: rows }));
    vi.stubGlobal('fetch', fetch);
    unmount = mountMobileWebShell(createMockApi(), {
      ...session,
      workspaceId: 'ws-1',
      role: 'collaborator',
    });
    await vi.waitFor(() =>
      expect(document.querySelector('[data-h5-today-badge]:not([hidden])')).toBeTruthy(),
    );
    const button = document.querySelector<HTMLButtonElement>('[data-h5-today-tab]')!;
    button.click();
    await vi.waitFor(() =>
      expect(document.querySelectorAll('.pulse-h5-attention button')).toHaveLength(2),
    );
    const first = document.querySelector<HTMLButtonElement>('.pulse-h5-attention button')!;
    expect(first.textContent).toContain('Review');
    expect(JSON.stringify(fetch.mock.calls)).not.toMatch(/ws-2|inbox|scheduled|triggers/);
    rows = [running];
    first.click();
    await vi.waitFor(() =>
      expect(button.querySelector<HTMLElement>('[data-h5-today-badge]')?.hidden).toBe(true),
    );
    expect(document.querySelector('.pulse-h5-attention')?.textContent).toContain('运行中');
    expect(document.querySelector<HTMLButtonElement>('.pulse-h5-return')?.hidden).toBe(true);
    rows = undefined;
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => expect(button.getAttribute('aria-label')).toContain('未知'));
    expect(document.querySelector('.pulse-h5-attention')?.textContent).toContain('未知');
  });

  it('keeps the original sign-in until the other host confirms the workspace read', async () => {
    const api = createMockApi();
    const credentials = {
      workspaceId: 'ws-2',
      endpoint: 'https://other.example.test',
      token: 'other',
    };
    window.localStorage.setItem(WEB_HOST_WORKSPACES_KEY, JSON.stringify([credentials]));
    let online = false;
    const request = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer other');
      if (String(input).endsWith('/v1/meta'))
        return Response.json({ ok: true, generation: 'test' });
      expect(JSON.parse(String(init?.body))).toEqual({ method: 'canvas.read', args: ['ws-2'] });
      return online
        ? Response.json({ ok: true, result: null })
        : new Response('offline', { status: 503 });
    });
    vi.stubGlobal('fetch', request);
    const commit = vi.fn();
    const navigation = createWorkspaceSwitch(
      { ...api, requiresSignIn: () => true },
      document.body,
      (id) => id,
      () => 'ws-1',
      commit,
    );
    await navigation.select('ws-2');
    expect(document.querySelector('dialog[open]')?.textContent).toContain('无法加载');
    expect(api.store.save).not.toHaveBeenCalled();
    expect(api.store.load).not.toHaveBeenCalled();
    online = true;
    await navigation.select('ws-2');
    expect(api.store.save).toHaveBeenCalledWith('__workspaces__', { activeId: 'ws-2' });
    expect(commit).not.toHaveBeenCalled();
    navigation.close();
  });

  it.each(['half', 'full'])('restores %s canvas chat after the task route exits', async (mode) => {
    vi.stubGlobal('innerWidth', 390);
    const run = {
      workspaceId: 'ws-2',
      sessionId: 's2',
      runId: 'run2',
      title: 'Review',
      requestId: 'ask',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ ok: true, items: [], attention: [run] })),
    );
    unmount = mountMobileWebShell(createMockApi(), session);
    const click = (selector: string) =>
      document.querySelector<HTMLButtonElement>(selector)!.click();
    click('[data-h5-tab="canvas"]');
    await vi.waitFor(() =>
      expect(document.querySelector('[data-h5-today-badge]:not([hidden])')).toBeTruthy(),
    );
    document.documentElement.dataset.pulseH5CanvasChat = mode;
    click('[data-h5-today-tab]');
    expect(document.documentElement.dataset.pulseH5CanvasChat).toBe(mode);
    click('.pulse-h5-attention button');
    await vi.waitFor(() => expect(document.documentElement.dataset.pulseH5Tab).toBe('chat'));
    const opened = vi.fn();
    window.addEventListener(H5_EXIT_GLOBAL_CHAT_EVENT, opened);
    try {
      click('.pulse-h5-return');
      await vi.waitFor(() =>
        expect(opened).toHaveBeenCalledWith(
          expect.objectContaining({ detail: { keepDockOpen: true } }),
        ),
      );
      expect(document.documentElement.dataset.pulseH5CanvasChat).toBe(mode);
    } finally {
      window.removeEventListener(H5_EXIT_GLOBAL_CHAT_EVENT, opened);
    }
  });

  it('invalidates pending writes and undo on a round trip, including file and image writes', async () => {
    const api = createMockApi();
    const owner = 'ws-1';
    const navigation = createWorkspaceSwitch(
      api,
      document.body,
      (id) => id,
      () => owner,
      vi.fn(),
    );
    const before = navigation.forWrite();
    const loading = before.store.load(owner);
    const switching = navigation.select('ws-2');
    navigation.close();
    await switching;
    expect((await loading).ok).toBe(false);
    expect((await before.store.save(owner, {})).ok).toBe(false);
    expect((await before.file.write('note.md', 'stale')).ok).toBe(false);
    expect((await before.file.saveImage(owner, 'stale')).ok).toBe(false);
    const after = navigation.forWrite();
    expect((await after.store.save('ws-2', {})).ok).toBe(false);
    vi.stubGlobal('navigator', { onLine: false });
    expect((await after.store.save(owner, {})).ok).toBe(false);
    expect(api.store.save).not.toHaveBeenCalled();
  });

  it('does not overwrite the canvas after a failed quick-create read', async () => {
    const api = createMockApi();
    unmount = mountMobileWebShell(api, session);
    await vi.waitFor(() => expect(document.querySelector('[data-h5-node]')).toBeTruthy());
    vi.mocked(api.store.load).mockResolvedValueOnce({ ok: false, error: 'offline' });
    document.querySelector<HTMLButtonElement>('[data-h5-action="quick-create"]')!.click();
    const titleInput = await vi.waitFor(() => {
      const el = document.querySelector<HTMLInputElement>('#pulse-h5-create-title');
      expect(el).toBeTruthy();
      return el!;
    });
    titleInput.value = 'New';
    document.querySelector<HTMLTextAreaElement>('#pulse-h5-create-content')!.value = 'Test';
    document
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(document.body.textContent).toContain('无法读取工作区'));
    expect(api.store.save).not.toHaveBeenCalled();
  });

  it('filters masonry cards by type, frame, and search without recreating the search input', async () => {
    unmount = mountMobileWebShell(createMockApi(), session);
    await new Promise((r) => setTimeout(r, 10));

    const searchInput = document.querySelector<HTMLInputElement>('#pulse-h5-search')!;
    expect(searchInput).toBeTruthy();
    expect(document.querySelectorAll('.pulse-h5-card')).toHaveLength(3);

    // Filter by type: image
    const imageChip = document.querySelector<HTMLButtonElement>(
      '[data-filter-kind="type"][data-filter-value="image"]',
    )!;
    imageChip.click();
    expect(document.querySelectorAll('.pulse-h5-card')).toHaveLength(1);
    expect(document.querySelector('.pulse-h5-card-title')?.textContent).toBe('Diagram');

    // Filter by frame: f1 (contains n1 and n3)
    const frameChip = document.querySelector<HTMLButtonElement>(
      '[data-filter-kind="frame"][data-filter-value="f1"]',
    )!;
    frameChip.click();
    expect(document.querySelectorAll('.pulse-h5-card')).toHaveLength(2);

    // Reset to all and search — input DOM node identity must remain identical (IME-safe).
    document.querySelector<HTMLButtonElement>('[data-filter-kind="all"]')!.click();
    searchInput.value = 'Design';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    expect(document.querySelector('#pulse-h5-search')).toBe(searchInput);
    expect(document.querySelectorAll('.pulse-h5-card')).toHaveLength(1);
    expect(document.querySelector('.pulse-h5-card-title')?.textContent).toBe('Architecture');
  });

  it.each(['admin', 'collaborator', 'editor', 'viewer'] as const)(
    'shares menu and action placement across tabs for %s',
    async (role) => {
      vi.stubGlobal('innerWidth', 320);
      unmount = mountMobileWebShell(createMockApi(), { ...session, role });
      const canUseToday = role === 'admin' || role === 'collaborator';
      expect(Boolean(document.querySelector('[data-h5-today-tab]'))).toBe(canUseToday);
      const readerButtons = document.querySelectorAll<HTMLElement>(
        '[data-h5-view="reader"] button',
      );
      expect(Array.from(readerButtons, (button) => button.dataset.h5Action)).toEqual([
        'back',
        'locate-node',
        ...(role === 'viewer' ? [] : ['toggle-edit']),
        ...(canUseToday ? ['ask-node'] : []),
      ]);
      const chatBar = document.querySelector<HTMLElement>('[data-h5-chat-topbar]')!;
      expect(chatBar.classList.contains('pulse-h5-float-topbar')).toBe(true);
      const chatMenu = chatBar.querySelector('[data-h5-action="open-drawer"]');
      expect(chatMenu?.querySelector('.pulse-h5-context-label')).toBeTruthy();
      expect(chatBar.querySelector('[data-h5-action="chat-history"]')).toBeNull();
      const chatRight = Array.from(
        chatBar.querySelectorAll<HTMLButtonElement>('.pulse-h5-pill-group button'),
      );
      expect(chatRight.every((button) => button.hasAttribute('aria-label'))).toBe(true);
      expect(chatRight.filter((b) => b.dataset.h5Action).map((b) => b.dataset.h5Action)).toEqual(
        role === 'viewer' ? [] : ['chat-new'],
      );

      for (const [tab, actions] of Object.entries({
        cards: ['more'],
        canvas: ['more', ...(role === 'viewer' ? [] : ['quick-create'])],
      })) {
        const bar = document.querySelector<HTMLElement>(`[data-h5-${tab}-topbar]`)!;
        expect(bar.classList.contains('pulse-h5-float-topbar')).toBe(true);
        expect(bar.querySelector('[data-h5-tab="chat"]')).toBeTruthy();
        expect(bar.querySelector('.pulse-h5-seg-group')).toBeTruthy();
        const buttons = bar.querySelectorAll<HTMLButtonElement>('.pulse-h5-pill-group button');
        expect(Array.from(buttons, (button) => button.dataset.h5Action)).toEqual(actions);
        expect(Array.from(buttons).every((button) => button.hasAttribute('aria-label'))).toBe(true);
      }
      document.querySelector<HTMLButtonElement>('[data-h5-tab="canvas"]')!.click();
      document
        .querySelector<HTMLButtonElement>('[data-h5-canvas-topbar] [data-h5-action="more"]')!
        .click();
      await vi.waitFor(() =>
        expect(document.querySelectorAll('[data-canvas-zoom]')).toHaveLength(4),
      );
    },
  );

  it('syncs workspace selection to React and switches to chat without double-toggling the FAB', async () => {
    const fab = document.createElement('button');
    fab.className = 'chat-floating-button';
    const fabClick = vi.fn();
    fab.addEventListener('click', fabClick);
    document.body.appendChild(fab);

    const selectedIds: string[] = [];
    const onSelect = (e: Event) => selectedIds.push((e as CustomEvent<{ id: string }>).detail.id);
    window.addEventListener(H5_SELECT_WORKSPACE_EVENT, onSelect);

    const tabs: string[] = [];
    const onTab = (e: Event) => tabs.push((e as CustomEvent<string>).detail);
    window.addEventListener('pulse-h5-tab-change', onTab);

    try {
      unmount = mountMobileWebShell(createMockApi(), session);
      await new Promise((r) => setTimeout(r, 10));
      document.querySelector<HTMLButtonElement>('[data-h5-tab="chat"]')!.click();

      const chatTopbar = document.querySelector<HTMLElement>('[data-h5-chat-topbar]')!;
      expect(chatTopbar.hidden).toBe(false);
      const triggers = chatTopbar.querySelectorAll<HTMLButtonElement>(
        '[data-h5-action="open-drawer"]',
      );
      expect(triggers).toHaveLength(1);
      expect(triggers[0].querySelector('[data-h5-chat-scope-label]')).not.toBeNull();
      triggers[0].click();
      expect(document.querySelector('.pulse-h5-drawer[role="dialog"]')).not.toBeNull();
      const picker = document.querySelector<HTMLButtonElement>('[data-drawer-projects]')!;
      expect(picker.getAttribute('aria-expanded')).toBe('false');
      picker.click();
      expect(picker.getAttribute('aria-expanded')).toBe('true');
      expect(document.querySelector<HTMLElement>('#pulse-h5-projects')!.hidden).toBe(false);
      document.querySelector<HTMLButtonElement>('[data-drawer-ws="ws-2"]')!.click();
      await vi.waitFor(() => expect(selectedIds).toContain('ws-2'));

      document.querySelector<HTMLButtonElement>('[data-h5-tab="canvas"]')!.click();
      document.querySelector<HTMLButtonElement>('[data-h5-tab="chat"]')!.click();
      expect(document.documentElement.dataset.pulseH5Tab).toBe('chat');
      expect(tabs.slice(-2)).toEqual(['canvas', 'chat']);
      // Must never click .chat-floating-button (which caused the double-toggle bug).
      expect(fabClick).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(H5_SELECT_WORKSPACE_EVENT, onSelect);
      window.removeEventListener('pulse-h5-tab-change', onTab);
    }
  });

  it.each(['admin', 'collaborator', 'editor', 'viewer'] as const)(
    'gates both node ask paths for %s',
    async (role) => {
      vi.stubGlobal('innerWidth', 390);
      const api = createMockApi();
      unmount = mountMobileWebShell(api, { ...session, role });
      await vi.waitFor(() => expect(document.querySelector('[data-h5-node="n1"]')).toBeTruthy());
      const canAsk = role === 'admin' || role === 'collaborator';
      expect(Boolean(document.querySelector('[data-h5-action="ask-node"]'))).toBe(canAsk);
      document.querySelector<HTMLButtonElement>('[data-h5-tab="canvas"]')!.click();
      const node = document.createElement('div');
      node.className = 'canvas-node';
      node.dataset.nodeId = 'n1';
      const header = document.createElement('div');
      header.className = 'node-header';
      header.onclick = (event) => event.stopPropagation();
      const add = document.createElement('button');
      add.className = 'node-add-to-chat';
      const original = vi.fn();
      add.onclick = original;
      header.append(add);
      node.append(header);
      document.body.append(node);
      const requests: unknown[] = [];
      const accept = (event: Event) => {
        const detail = (event as CustomEvent).detail;
        detail.accepted = true;
        requests.push(detail);
      };
      window.addEventListener(H5_ASK_NODE_EVENT, accept);
      try {
        add.click();
        window.dispatchEvent(new Event(H5_COMPOSER_READY_EVENT));
        expect(original).not.toHaveBeenCalled();
        expect(requests).toEqual(
          canAsk ? [{ nodeId: 'n1', workspaceId: 'ws-1', accepted: true }] : [],
        );
        document.querySelector<HTMLButtonElement>('[data-h5-canvas-chat="close"]')?.click();
        window.dispatchEvent(
          new CustomEvent('pulse-h5-open-node-sheet', {
            detail: { workspaceId: 'ws-1', nodeId: 'n1' },
          }),
        );
        expect(Boolean(document.querySelector('[data-ns-action="ask"]'))).toBe(canAsk);
        const remove = document.querySelector<HTMLButtonElement>('[data-ns-action="delete"]');
        expect(Boolean(remove)).toBe(role !== 'viewer');
        remove?.click();
        if (remove) expect(remove.textContent).toBe('再次点击删除');
        document.querySelector<HTMLButtonElement>('[data-ns-close]')!.click();
        expect(api.store.save).not.toHaveBeenCalled();
      } finally {
        window.removeEventListener(H5_ASK_NODE_EVENT, accept);
      }
    },
  );

  it.each(['open-drawer', 'chat-new'])('drops undelivered mentions before %s', async (action) => {
    vi.stubGlobal('innerWidth', 390);
    unmount = mountMobileWebShell(createMockApi(), session);
    const click = (selector: string) =>
      document.querySelector<HTMLButtonElement>(selector)!.click();
    click('[data-h5-tab="cards"]');
    await vi.waitFor(() => expect(document.querySelector('[data-h5-node="n1"]')).toBeTruthy());
    click('[data-h5-node="n1"]');
    const request = vi.fn();
    const page = document.createElement('div');
    page.dataset.chatSurface = 'page';
    page.dataset.chatStore = 'ws-1';
    document.body.append(page);
    window.addEventListener(H5_ASK_NODE_EVENT, request);
    try {
      click('[data-h5-action="ask-node"]');
      window.dispatchEvent(new Event(H5_CHAT_HEADER_CHANGE));
      const button = document.querySelector<HTMLButtonElement>(
        `[data-h5-chat-topbar] [data-h5-action="${action}"]`,
      )!;
      expect(button.disabled).toBe(false);
      button.click();
      window.dispatchEvent(new Event(H5_COMPOSER_READY_EVENT));
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener(H5_ASK_NODE_EVENT, request);
    }
  });

  it('supports quick-create, edit/delete and cancels a pending node mention when leaving chat', async () => {
    vi.stubGlobal('innerWidth', 320);
    unmount = mountMobileWebShell(createMockApi(), session);
    await new Promise((r) => setTimeout(r, 10));

    // Quick create a new note
    document.querySelector<HTMLButtonElement>('[data-h5-action="quick-create"]')!.click();
    const titleInput = await vi.waitFor(() => {
      const el = document.querySelector<HTMLInputElement>('#pulse-h5-create-title');
      expect(el).toBeTruthy();
      return el!;
    });
    const contentInput = document.querySelector<HTMLTextAreaElement>('#pulse-h5-create-content')!;
    titleInput.value = 'Quick Idea';
    contentInput.value = 'Ship H5 fast';
    document
      .querySelector<HTMLFormElement>('#pulse-h5-create-form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 20));
    expect(document.querySelectorAll('.pulse-h5-card')).toHaveLength(4);

    const request = vi.fn();
    window.addEventListener(H5_ASK_NODE_EVENT, request);
    document.querySelector<HTMLButtonElement>('[data-h5-tab="cards"]')!.click();
    document.querySelector<HTMLButtonElement>('[data-h5-node="n1"]')!.click();
    document.querySelector<HTMLButtonElement>('[data-h5-action="ask-node"]')!.click();
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: { workspaceId: 'ws-1', nodeId: 'n1', accepted: false },
      }),
    );
    expect(document.documentElement.dataset.pulseH5Global).toBeUndefined();

    // Switch back to cards -> edit and delete n1
    document.querySelector<HTMLButtonElement>('[data-h5-tab="cards"]')!.click();
    window.dispatchEvent(new Event(H5_COMPOSER_READY_EVENT));
    window.removeEventListener(H5_ASK_NODE_EVENT, request);
    expect(request).toHaveBeenCalledTimes(1);
    document.querySelector<HTMLButtonElement>('[data-h5-node="n1"]')!.click();
    document.querySelector<HTMLButtonElement>('[data-h5-action="toggle-edit"]')!.click();
    const editTitle = document.querySelector<HTMLInputElement>('#pulse-h5-edit-title')!;
    editTitle.value = 'Updated Architecture';
    document
      .querySelector<HTMLFormElement>('#pulse-h5-edit-form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 20));
    expect(document.querySelector('.pulse-h5-reader-title')?.textContent).toBe(
      'Updated Architecture',
    );

    document.querySelector<HTMLButtonElement>('[data-h5-action="toggle-edit"]')!.click();
    document.querySelector<HTMLButtonElement>('[data-h5-action="delete-node"]')!.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(document.querySelectorAll('.pulse-h5-card')).toHaveLength(3);
  });

  it('renders visual SVG mindmaps in cards/reader with zoom and exposes Global Agent tab', async () => {
    const api = createMockApi();
    const baseLoad = api.store.load;
    api.store.load = vi.fn(async (wsId: string) => {
      const res = await baseLoad(wsId);
      if (wsId !== '__workspaces__' && res.data) {
        return {
          ...res,
          data: {
            ...res.data,
            nodes: [
              ...(res.data.nodes ?? []),
              {
                id: 'mm1',
                type: 'mindmap',
                title: 'Product Map',
                x: 40,
                y: 260,
                width: 400,
                height: 240,
                data: {
                  layout: 'right',
                  root: {
                    id: 'r',
                    text: 'Pulse Canvas',
                    children: [
                      { id: 'c1', text: 'Web H5', children: [] },
                      { id: 'c2', text: 'Global Agent', children: [] },
                    ],
                  },
                },
              },
            ],
          },
        };
      }
      return res;
    }) as typeof api.store.load;

    const events: string[] = [];
    const onOpen = () => events.push('open-global');
    const onExit = () => events.push('exit-global');
    window.addEventListener(H5_OPEN_GLOBAL_CHAT_EVENT, onOpen);
    window.addEventListener(H5_EXIT_GLOBAL_CHAT_EVENT, onExit);
    try {
      unmount = mountMobileWebShell(api, session);
      await new Promise((r) => setTimeout(r, 10));

      expect(document.querySelector('[data-h5-nav-orb]')).toBeNull();
      expect(document.querySelector('[data-h5-today-tab]')).toBeTruthy();
      expect(document.documentElement.dataset.pulseH5Tab).toBe('chat');

      // Switching to Cards renders real SVG mindmap preview
      document.querySelector<HTMLButtonElement>('[data-h5-tab="cards"]')!.click();
      const mmCard = document.querySelector<HTMLButtonElement>('[data-h5-node="mm1"]')!;
      expect(mmCard.querySelector('svg.pulse-h5-mindmap-thumb-svg')).toBeTruthy();

      // Opening reader renders full SVG mindmap with zoom controls
      mmCard.click();
      expect(document.querySelector('svg.pulse-h5-mindmap-svg')).toBeTruthy();
      expect(document.querySelector('.pulse-h5-mindmap-pct')?.textContent).toBe('100%');
      document.querySelector<HTMLButtonElement>('[data-h5-action="mm-zoom-in"]')!.click();
      expect(document.querySelector('.pulse-h5-mindmap-pct')?.textContent).toBe('125%');

      // Switching back to Chat via topbar back-to-chat pill
      document.querySelector<HTMLButtonElement>('[data-h5-tab="chat"]')!.click();
      expect(document.documentElement.dataset.pulseH5Tab).toBe('chat');
    } finally {
      window.removeEventListener(H5_OPEN_GLOBAL_CHAT_EVENT, onOpen);
      window.removeEventListener(H5_EXIT_GLOBAL_CHAT_EVENT, onExit);
    }
  });

  it('lets visualViewport own keyboard state when the drawer returns focus', async () => {
    vi.stubGlobal('innerWidth', 390);
    vi.stubGlobal(
      'visualViewport',
      Object.assign(new EventTarget(), {
        height: window.innerHeight,
        offsetTop: 0,
      }),
    );
    unmount = mountMobileWebShell(createMockApi(), session);
    document.querySelector<HTMLButtonElement>('[data-h5-action="open-drawer"]')!.click();
    const close = document.querySelector<HTMLButtonElement>('[data-drawer-close]')!;
    close.focus();
    close.blur();
    close.click();
    document.documentElement.dataset.pulseH5Keyboard = 'true';
    await new Promise((resolve) => setTimeout(resolve, 160));
    expect(document.documentElement.dataset.pulseH5Keyboard).toBe('true');
    window.visualViewport?.dispatchEvent(new Event('resize'));
    expect(document.documentElement.dataset.pulseH5Keyboard).toBeUndefined();
  });

  it('sets data-pulse-h5-keyboard when focusing a text input or contenteditable composer on mobile', async () => {
    const origWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    const composer = document.createElement('div');
    composer.setAttribute('contenteditable', 'true');
    composer.tabIndex = 0;
    document.body.appendChild(composer);
    try {
      unmount = mountMobileWebShell(createMockApi(), session);
      await new Promise((r) => setTimeout(r, 10));
      expect(document.documentElement.dataset.pulseH5Keyboard).toBeUndefined();

      composer.focus();
      composer.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      expect(document.documentElement.dataset.pulseH5Keyboard).toBe('true');

      composer.blur();
      composer.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 150));
      expect(document.documentElement.dataset.pulseH5Keyboard).toBeUndefined();
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: origWidth, configurable: true });
    }
  });

  it('tracks the live page across manifest refresh, rename, pending selection and unmount', async () => {
    const page = document.createElement('div');
    page.dataset.chatSurface = 'page';
    page.dataset.chatStore = 'ws-2';
    page.dataset.chatTitle = 'Release';
    page.innerHTML = '<button data-chat-action="new"></button>';
    document.body.append(page);
    const create = vi.fn();
    page.querySelector('button')!.onclick = create;
    history.replaceState(null, '', '/?h5_tab=chat&h5_scope=global');
    try {
      unmount = mountMobileWebShell(createMockApi(), session);
      const title = document.querySelector('[data-h5-chat-title]')!;
      const label = document.querySelector('[data-h5-chat-scope-label]')!;
      const refresh = () => window.dispatchEvent(new Event(H5_CHAT_HEADER_CHANGE));
      await vi.waitFor(() => expect(label.textContent).toBe('Second'));
      expect(title.textContent).toBe('Release');
      page.dataset.chatTitle = '<Renamed>';
      refresh();
      expect(title.textContent).toBe('<Renamed>');
      delete page.dataset.chatStore;
      refresh();
      expect(title.textContent).toBe('');
      document.querySelector<HTMLButtonElement>('[data-h5-action="chat-new"]')!.click();
      expect(create).not.toHaveBeenCalled();
      page.dataset.chatStore = '__global_chat__';
      page.dataset.chatTitle = 'New AI chat';
      refresh();
      expect(label.textContent).toBe('全局');
      page.remove();
      refresh();
      expect(title.textContent).toBe('');
    } finally {
      history.replaceState(null, '', '/');
    }
  });

  it('uses the Chinese global session label for the shortcut and search results', async () => {
    const lang = document.documentElement.lang;
    document.documentElement.lang = 'zh-CN';
    try {
      const api = createMockApi();
      Object.assign(api, {
        agent: {
          listSessions: async () => ({
            ok: true,
            sessions: [{ sessionId: 'thread', messageCount: 1, date: '2026-01-01' }],
          }),
        },
      });
      unmount = mountMobileWebShell(api, session);
      document
        .querySelector<HTMLButtonElement>('[data-h5-chat-topbar] [data-h5-action="open-drawer"]')!
        .click();
      expect(document.querySelector('[data-drawer-action="global"]')?.textContent).toBe('全局会话');
      const search = document.querySelector<HTMLInputElement>('.pulse-h5-drawer-search')!;
      search.value = '全局会话';
      search.dispatchEvent(new Event('input'));
      await vi.waitFor(() =>
        expect(document.querySelector('.pulse-h5-recent-row small')?.textContent).toBe('全局会话'),
      );
      expect(document.querySelector('.pulse-h5-recent-row span')?.textContent).toBe('未命名会话');
    } finally {
      document.documentElement.lang = lang;
    }
  });

  it('separates H5 chats, workspace actions and device controls in English', async () => {
    const lang = document.documentElement.lang;
    document.documentElement.lang = 'en';
    const page = document.createElement('div');
    page.dataset.chatSurface = 'page';
    page.dataset.chatStore = '__global_chat__';
    document.body.append(page);
    history.replaceState(null, '', '/?h5_tab=chat&h5_scope=global');
    try {
      unmount = mountMobileWebShell(createMockApi(), session);
      await vi.waitFor(() => expect(document.querySelector('[data-h5-chat-topbar]')).toBeTruthy());
      document
        .querySelector<HTMLButtonElement>('[data-h5-chat-topbar] [data-h5-action="open-drawer"]')!
        .click();
      const picker = document.querySelector<HTMLButtonElement>('[data-drawer-projects]')!;
      const projects = document.querySelector<HTMLElement>('#pulse-h5-projects')!;
      const devices = document.querySelector<HTMLDetailsElement>('.pulse-h5-connections')!;
      expect(devices.open).toBe(false);
      expect(devices.textContent).toContain('Devices and settings');
      expect(devices.textContent).not.toMatch(/[一-龥]/);
      expect(projects.hidden).toBe(true);
      expect(projects.querySelector('[data-drawer-action="join-ws"]')).not.toBeNull();
      expect(projects.querySelector('[data-drawer-action="today"]')).toBeNull();
      devices.open = true;
      picker.click();
      expect(devices.open).toBe(false);
      expect(picker.textContent).toContain('Back to chats');
      expect(projects.hidden).toBe(false);
      expect(
        projects.querySelector('[data-drawer-action="global"]')?.getAttribute('aria-current'),
      ).toBe('true');
      picker.click();
      expect(picker.textContent).toContain('Pulse Agent');
    } finally {
      history.replaceState(null, '', '/');
      document.documentElement.lang = lang;
    }
  });

  it('uses active Project Router workspace label by default and Pulse Agent in drawer global shortcut', async () => {
    unmount = mountMobileWebShell(createMockApi(), session);
    await new Promise((r) => setTimeout(r, 10));

    expect(document.querySelector('[data-h5-chat-scope-label]')?.textContent).toBe('Main');
    document
      .querySelector<HTMLButtonElement>('[data-h5-chat-topbar] [data-h5-action="open-drawer"]')!
      .click();
    expect(document.querySelector('[data-drawer-action="global"]')?.textContent).toContain(
      'Pulse Agent',
    );
  });

  it('restores workspace chat scope once after cross-host reload and defaults to Project Router chat', async () => {
    writePendingWebNav({ workspaceId: 'ws-2', chatScope: 'workspace', tab: 'chat' });

    const events: Array<{ type: string; keepDockOpen?: boolean }> = [];
    const onOpen = () => events.push({ type: 'open-global' });
    const onExit = (e: Event) =>
      events.push({
        type: 'exit-global',
        keepDockOpen: (e as CustomEvent<{ keepDockOpen?: boolean }>).detail?.keepDockOpen,
      });
    window.addEventListener(H5_OPEN_GLOBAL_CHAT_EVENT, onOpen);
    window.addEventListener(H5_EXIT_GLOBAL_CHAT_EVENT, onExit);
    try {
      unmount = mountMobileWebShell(createMockApi(), session);
      await new Promise((r) => setTimeout(r, 10));

      expect(document.documentElement.dataset.pulseH5Tab).toBe('chat');
      expect(document.documentElement.dataset.pulseH5Global).toBeUndefined();
      expect(document.querySelector('[data-h5-chat-scope-label]')?.textContent).toBe('Second');
      expect(events.some((ev) => ev.type === 'open-global')).toBe(false);
      expect(events.some((ev) => ev.type === 'exit-global' && ev.keepDockOpen === true)).toBe(true);

      document
        .querySelector<HTMLButtonElement>('[data-h5-chat-topbar] [data-h5-action="open-drawer"]')!
        .click();
      document.querySelector<HTMLButtonElement>('[data-drawer-projects]')!.click();
      expect(document.querySelector('[data-drawer-ws="ws-2"]')?.getAttribute('aria-current')).toBe(
        'true',
      );
      document.querySelector<HTMLButtonElement>('[data-drawer-close]')!.click();

      // Subsequent mount without pending nav defaults to active Project Router workspace chat.
      unmount();
      unmount = null;
      events.length = 0;

      unmount = mountMobileWebShell(createMockApi(), session);
      await new Promise((r) => setTimeout(r, 10));
      expect(document.documentElement.dataset.pulseH5Tab).toBe('chat');
      expect(document.documentElement.dataset.pulseH5Global).toBeUndefined();
      expect(document.querySelector('[data-h5-chat-scope-label]')?.textContent).toBe('Main');
    } finally {
      window.removeEventListener(H5_OPEN_GLOBAL_CHAT_EVENT, onOpen);
      window.removeEventListener(H5_EXIT_GLOBAL_CHAT_EVENT, onExit);
    }
  });

  it('exposes single-hand canvas zoom actions inside the Canvas "更多" menu sheet', async () => {
    const actions: string[] = [];
    const onZoom = (e: Event) => actions.push((e as CustomEvent<{ action: string }>).detail.action);
    window.addEventListener(H5_CANVAS_ZOOM_EVENT, onZoom);
    try {
      unmount = mountMobileWebShell(createMockApi(), session);
      await new Promise((r) => setTimeout(r, 10));

      document.querySelector<HTMLButtonElement>('[data-h5-tab="canvas"]')!.click();
      const moreBtn = document.querySelector<HTMLButtonElement>(
        '[data-h5-canvas-topbar] [data-h5-action="more"]',
      );
      expect(moreBtn).toBeTruthy();
      moreBtn!.click();

      await vi.waitFor(() =>
        expect(document.querySelector('[data-h5-canvas-zoom-section]')).toBeTruthy(),
      );
      document.querySelector<HTMLButtonElement>('[data-canvas-zoom="zoom-in"]')!.click();
      document.querySelector<HTMLButtonElement>('[data-canvas-zoom="zoom-out"]')!.click();
      document.querySelector<HTMLButtonElement>('[data-canvas-zoom="fit-all"]')!.click();
      moreBtn!.click();
      const resetBtn = await vi.waitFor(() => {
        const el = document.querySelector<HTMLButtonElement>('[data-canvas-zoom="reset-100"]');
        expect(el).toBeTruthy();
        return el!;
      });
      resetBtn.click();

      expect(actions).toEqual(['zoom-in', 'zoom-out', 'fit-all', 'reset-100']);
    } finally {
      window.removeEventListener(H5_CANVAS_ZOOM_EVENT, onZoom);
    }
  });
});
