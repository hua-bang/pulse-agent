import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const resolveRemoteWorkspaceTarget = vi.fn();
vi.mock('../remote/client', () => ({
  resolveRemoteWorkspaceTarget: (...args: unknown[]) => resolveRemoteWorkspaceTarget(...args),
}));

import { sanitizeDroppedFileName, stageDroppedFile } from './stage-dropped-file';

describe('stageDroppedFile', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pulse-stage-drop-'));
    resolveRemoteWorkspaceTarget.mockReset();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('preserves Unicode filenames while stripping unsafe path characters', () => {
    expect(sanitizeDroppedFileName('../BoxPilot_项目阶段:2026?.pdf')).toBe('BoxPilot_项目阶段_2026_.pdf');
  });

  it('returns localPath directly for local workspaces without copying', async () => {
    resolveRemoteWorkspaceTarget.mockResolvedValue(null);
    const pdfPath = join(dir, 'report.pdf');
    writeFileSync(pdfPath, '%PDF-1.7');

    const res = await stageDroppedFile({
      storeDir: dir,
      workspaceId: 'ws-local',
      fileName: 'report.pdf',
      localPath: pdfPath,
    });

    expect(res).toEqual({
      ok: true,
      filePath: pdfPath,
      fileName: 'report.pdf',
      remote: false,
    });
  });

  it('uploads local PDF to VPS daemon and returns the remote Linux path', async () => {
    resolveRemoteWorkspaceTarget.mockResolvedValue({
      endpoint: 'http://127.0.0.1:4310',
      token: 'secret-tok',
      remoteWorkspaceId: 'ws-remote',
    });
    const pdfPath = join(dir, 'BoxPilot_进度报告.pdf');
    writeFileSync(pdfPath, '%PDF-1.7 content');

    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      uri: 'pulse-remote:///ws-remote/uploads/1000-BoxPilot_进度报告.pdf',
      path: '/root/.pulse-coder/vps-data/ws-remote/uploads/1000-BoxPilot_进度报告.pdf',
    }), { status: 200 })) as unknown as typeof fetch;

    const res = await stageDroppedFile({
      storeDir: dir,
      workspaceId: 'ws-1',
      fileName: 'BoxPilot_进度报告.pdf',
      localPath: pdfPath,
      now: () => 1000,
      fetchImpl,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(String(url)).toContain('/v1/files?uri=pulse-remote%3A%2F%2F%2Fws-remote%2Fuploads%2F1000-');
    expect((init as RequestInit).method).toBe('PUT');
    expect(res).toEqual({
      ok: true,
      filePath: '/root/.pulse-coder/vps-data/ws-remote/uploads/1000-BoxPilot_进度报告.pdf',
      fileName: 'BoxPilot_进度报告.pdf',
      remote: true,
    });
  });
});
