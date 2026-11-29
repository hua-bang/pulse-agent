// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import type { WebHostAuthSession } from './types';
import { WEB_HOST_STORAGE_KEY, WEB_HOST_WORKSPACES_KEY } from './types';
import { joinShareFromWeb, type WebJoinShareDeps } from './webJoinShare';

const session = (overrides: Partial<WebHostAuthSession> = {}): WebHostAuthSession => ({
  endpoint: 'https://vps.example.test',
  token: 'admin-token',
  role: 'admin',
  senderName: 'Jasper',
  clientId: 'web-1',
  ...overrides,
});

const invite = (payload: Record<string, unknown>) =>
  `pulse-share://v1/${Buffer.from(JSON.stringify({ v: 1, ...payload }), 'utf8').toString('base64url')}`;

function fakeDeps(verifyOverride?: WebJoinShareDeps['verify']) {
  const events: string[] = [];
  const deps: WebJoinShareDeps = {
    reload: () => events.push('reload'),
    setActiveWorkspace: (id) => events.push(`active:${id}`),
    verify:
      verifyOverride ??
      (async (creds) => ({
        ok: true,
        session: {
          endpoint: creds.endpoint,
          token: creds.token,
          role: 'collaborator',
          workspaceId: 'ws-2',
          ...(creds.workspaceName ? { workspaceName: creds.workspaceName } : {}),
          senderName: creds.senderName ?? 'Jasper',
          clientId: 'web-1',
        },
      })),
  };
  return { deps, events };
}

/** A join that reloads never settles; race it so the test can inspect side effects. */
const settledWithin = async <T>(promise: Promise<T>) =>
  Promise.race([promise, new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 20))]);

describe('joinShareFromWeb', () => {
  afterEach(() => window.localStorage.clear());

  it('opens the workspace directly for an admin on the same daemon', async () => {
    const { deps, events } = fakeDeps();
    const code = invite({ endpoint: 'https://vps.example.test/', workspaceId: 'ws-1', token: 'sh_1', name: 'wayzao' });

    expect(await settledWithin(joinShareFromWeb(session(), code, deps))).toBe('pending');
    expect(events).toEqual(['active:ws-1', 'reload']);
    expect(window.localStorage.getItem(WEB_HOST_STORAGE_KEY)).toBeNull();
  });

  it('keeps the existing shared workspace and adds the newly joined one without signing out', async () => {
    const { deps, events } = fakeDeps();
    const current = session({
      role: 'collaborator',
      token: 'sh_1',
      workspaceId: 'ws-1',
      workspaceName: 'wayzao',
    });
    const code = invite({ endpoint: 'https://other.example.test', workspaceId: 'ws-2', token: 'sh_2', name: 'Team' });

    expect(await settledWithin(joinShareFromWeb(current, code, deps))).toBe('pending');
    expect(events).toEqual(['active:ws-2', 'reload']);
    expect(JSON.parse(window.localStorage.getItem(WEB_HOST_STORAGE_KEY) ?? '{}')).toEqual({
      endpoint: 'https://other.example.test',
      token: 'sh_2',
      senderName: 'Jasper',
      workspaceName: 'Team',
    });
    expect(JSON.parse(window.localStorage.getItem(WEB_HOST_WORKSPACES_KEY) ?? '[]')).toEqual([
      {
        workspaceId: 'ws-1',
        workspaceName: 'wayzao',
        endpoint: 'https://vps.example.test',
        token: 'sh_1',
        senderName: 'Jasper',
      },
      {
        workspaceId: 'ws-2',
        workspaceName: 'Team',
        endpoint: 'https://other.example.test',
        token: 'sh_2',
        senderName: 'Jasper',
      },
    ]);
  });

  it('returns the verification error and keeps current credentials when invite token is invalid', async () => {
    const { deps, events } = fakeDeps(async () => ({ ok: false, error: 'Invalid or expired token (401).' }));
    const code = invite({ endpoint: 'https://other.example.test', workspaceId: 'ws-2', token: 'bad-token' });

    expect(await joinShareFromWeb(session(), code, deps)).toEqual({
      ok: false,
      error: 'Invalid or expired token (401).',
    });
    expect(events).toEqual([]);
    expect(window.localStorage.getItem(WEB_HOST_STORAGE_KEY)).toBeNull();
  });

  it('reports a share session that already uses this invite', async () => {
    const { deps, events } = fakeDeps();
    const code = invite({ endpoint: 'https://vps.example.test', workspaceId: 'ws-1', token: 'sh_1' });
    const shared = session({ role: 'collaborator', token: 'sh_1', workspaceId: 'ws-1' });

    expect((await joinShareFromWeb(shared, code, deps)).ok).toBe(false);
    expect(events).toEqual([]);
  });
});
