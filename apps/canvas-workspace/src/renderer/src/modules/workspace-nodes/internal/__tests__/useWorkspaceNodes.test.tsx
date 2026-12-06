// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceEntry } from '../../../../shared/workspaces';
import type { WorkspaceNodeListItem } from '../../../../types';
import { I18nProvider } from '../../../../i18n';
import { useAllWorkspaceNodeList } from '../useWorkspaceNodes';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  delete (window as { canvasWorkspace?: unknown }).canvasWorkspace;
});

const WORKSPACES = [
  { id: 'ws-local', name: 'Local' },
  { id: 'ws-remote', name: 'Remote VPS' },
] as WorkspaceEntry[];

const sampleNode = (id: string): WorkspaceNodeListItem => ({
  id,
  type: 'text',
  title: `Node ${id}`,
  tags: ['tag-1'],
  hasData: true,
  linkCount: 0,
  updatedAt: 100,
});

function renderHook(workspaces: WorkspaceEntry[]) {
  window.localStorage.setItem('pulse-canvas.language', 'en');
  let latest: ReturnType<typeof useAllWorkspaceNodeList> | null = null;
  const Harness = () => {
    latest = useAllWorkspaceNodeList(workspaces);
    return null;
  };
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      <I18nProvider>
        <Harness />
      </I18nProvider>,
    );
  });
  return () => latest!;
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('useAllWorkspaceNodeList', () => {
  it('keeps nodes from healthy workspaces when one workspace fails with an auth error', async () => {
    const list = vi.fn(async (workspaceId: string) => {
      if (workspaceId === 'ws-remote') {
        return { ok: false as const, error: 'Invalid or missing Bearer token' };
      }
      return {
        ok: true as const,
        nodes: [sampleNode('n1')],
        tags: [{ id: 'tag-1', name: 'Notes' }],
      };
    });
    (window as { canvasWorkspace?: unknown }).canvasWorkspace = {
      workspaceNodes: { list },
    };

    const getState = renderHook(WORKSPACES);
    await flushMicrotasks();

    expect(getState().loading).toBe(false);
    expect(getState().nodes).toHaveLength(1);
    expect(getState().nodes[0].id).toBe('n1');
    expect(getState().nodes[0].workspaceId).toBe('ws-local');
    expect(getState().tags).toEqual([{ id: 'tag-1', name: 'Notes' }]);
    expect(getState().error).toBe(
      'Some workspaces could not be loaded: Remote VPS: Invalid or missing Bearer token',
    );
  });

  it('keeps healthy workspaces when another workspace rejects', async () => {
    const list = vi.fn(async (workspaceId: string) => {
      if (workspaceId === 'ws-remote') {
        throw new Error('ECONNREFUSED');
      }
      return {
        ok: true as const,
        nodes: [sampleNode('n2')],
        tags: [],
      };
    });
    (window as { canvasWorkspace?: unknown }).canvasWorkspace = {
      workspaceNodes: { list },
    };

    const getState = renderHook(WORKSPACES);
    await flushMicrotasks();

    expect(getState().nodes.map((node) => node.id)).toEqual(['n2']);
    expect(getState().error).toBe(
      'Some workspaces could not be loaded: Remote VPS: ECONNREFUSED',
    );
  });

  it('reports the workspace and reason when the only workspace fails', async () => {
    const list = vi.fn(async () => ({
      ok: false as const,
      error: 'Invalid or missing Bearer token',
    }));
    (window as { canvasWorkspace?: unknown }).canvasWorkspace = {
      workspaceNodes: { list },
    };

    const getState = renderHook([WORKSPACES[1]]);
    await flushMicrotasks();

    expect(getState().nodes).toEqual([]);
    expect(getState().error).toBe('Remote VPS: Invalid or missing Bearer token');
  });
});
