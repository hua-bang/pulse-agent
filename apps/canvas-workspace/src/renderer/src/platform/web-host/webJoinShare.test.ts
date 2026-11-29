// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import type { WebHostAuthSession } from './types';
import { WEB_HOST_STORAGE_KEY } from './types';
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

function fakeDeps(confirmed = true) {
  const events: string[] = [];
  const deps: WebJoinShareDeps = {
    confirm: () => {
      events.push('confirm');
      return confirmed;
    },
    reload: () => events.push('reload'),
    setActiveWorkspace: (id) => events.push(`active:${id}`),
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

  it('switches the sign-in to the invite token after the user confirms', async () => {
    const { deps, events } = fakeDeps(true);
    const code = invite({ endpoint: 'https://other.example.test', workspaceId: 'ws-2', token: 'sh_2', name: 'Team' });

    expect(await settledWithin(joinShareFromWeb(session(), code, deps))).toBe('pending');
    expect(events).toEqual(['confirm', 'reload']);
    expect(JSON.parse(window.localStorage.getItem(WEB_HOST_STORAGE_KEY) ?? '{}')).toEqual({
      endpoint: 'https://other.example.test',
      token: 'sh_2',
      senderName: 'Jasper',
      workspaceName: 'Team',
    });
  });

  it('keeps the current sign-in when the user cancels', async () => {
    const { deps, events } = fakeDeps(false);
    const code = invite({ endpoint: 'https://other.example.test', workspaceId: 'ws-2', token: 'sh_2' });

    expect(await joinShareFromWeb(session(), code, deps)).toEqual({ ok: false, error: 'Join canceled.' });
    expect(events).toEqual(['confirm']);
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
