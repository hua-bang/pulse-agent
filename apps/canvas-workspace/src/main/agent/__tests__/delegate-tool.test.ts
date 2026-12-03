import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGlobalCanvasTools } from '../tools';
import { setWorkspaceDelegationRunner, type WorkspaceDelegationRequest } from '../tools/agents';

afterEach(() => {
  setWorkspaceDelegationRunner(null);
});

describe('Desktop Global Super Agent delegate_to_workspace tool', () => {
  it('is exposed in interactive global chat but omitted from non-interactive global chat', () => {
    const restricted = createGlobalCanvasTools();
    expect(restricted.delegate_to_workspace).toBeUndefined();

    const interactive = createGlobalCanvasTools({ allowWorkspaceTargetedTools: true });
    expect(interactive.delegate_to_workspace).toBeDefined();
  });

  it('delegates tasks to the registered workspace runner and returns DelegationCards-compatible JSON', async () => {
    const runner = vi.fn(async (req: WorkspaceDelegationRequest) => ({
      ok: true,
      dispatched: !req.wait,
      nodeId: 'local',
      workspaceId: req.workspaceId,
      sessionId: req.sessionId ?? 'conv-worker-1',
      reused: Boolean(req.sessionId),
      summary: req.wait ? 'All tests passed.' : 'Dispatched asynchronously.',
    }));
    setWorkspaceDelegationRunner(runner);

    const { delegate_to_workspace } = createGlobalCanvasTools({ allowWorkspaceTargetedTools: true });
    const raw = await delegate_to_workspace.execute({
      workspaceId: 'ws-demo',
      task: 'Run unit tests',
    });
    const parsed = JSON.parse(String(raw));
    expect(parsed).toEqual({
      ok: true,
      dispatched: true,
      nodeId: 'local',
      workspaceId: 'ws-demo',
      sessionId: 'conv-worker-1',
      reused: false,
      summary: 'Dispatched asynchronously.',
    });
    expect(runner).toHaveBeenCalledWith({
      workspaceId: 'ws-demo',
      task: 'Run unit tests',
      wait: false,
    });
  });

  it('returns structured error JSON when runner is not initialized', async () => {
    const { delegate_to_workspace } = createGlobalCanvasTools({ allowWorkspaceTargetedTools: true });
    const raw = await delegate_to_workspace.execute({
      workspaceId: 'ws-demo',
      task: 'Inspect repo',
    });
    const parsed = JSON.parse(String(raw));
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toContain('not initialized');
  });
});
