import { promises as fs } from 'fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../remote/config', () => ({
  getRemoteWorkspaceConfig: vi.fn(() => null),
  isRemoteRuntimeEnabled: vi.fn(() => false),
}));

import { getRemoteWorkspaceConfig, isRemoteRuntimeEnabled } from '../../remote/config';
import { prepareAgentNodePrompt } from './agents';

describe('prepareAgentNodePrompt', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('falls back to inlinePrompt without local mkdir on remote/shared runtime workspaces', async () => {
    vi.mocked(getRemoteWorkspaceConfig).mockReturnValueOnce({ kind: 'vps', endpoint: 'http://remote', token: 'tok' } as never);
    vi.mocked(isRemoteRuntimeEnabled).mockReturnValueOnce(true);
    const mkdirSpy = vi.spyOn(fs, 'mkdir');

    const longPrompt = 'a'.repeat(800);
    const res = await prepareAgentNodePrompt('ws-shared', '/Users/other-mac/project', longPrompt);
    expect(res).toEqual({ inlinePrompt: longPrompt, promptFile: '' });
    expect(mkdirSpy).not.toHaveBeenCalled();
  });

  it('falls back to inlinePrompt when local fs.mkdir throws EACCES on a foreign path', async () => {
    const eacces = Object.assign(new Error("EACCES: permission denied, mkdir '/Users/colepol'"), { code: 'EACCES' });
    vi.spyOn(fs, 'mkdir').mockRejectedValueOnce(eacces);

    const longPrompt = 'b'.repeat(800);
    const res = await prepareAgentNodePrompt('ws-local', '/Users/colepol/project', longPrompt);
    expect(res).toEqual({ inlinePrompt: longPrompt, promptFile: '' });
  });
});
