import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir(), isPackaged: false, on: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  net: { fetch: globalThis.fetch },
}));

vi.mock('./runtime', () => ({
  getDesktopProactiveService: vi.fn(),
}));

import { createProactiveTools } from '../agent/tools/proactive';
import { DesktopProactiveService } from './store';

let tempDir: string | null = null;

afterEach(async () => {
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

describe('DesktopProactiveService & desktop proactive tools', () => {
  it('supports 5-minute command on_change heartbeat with 0-token unchanged skip and wakeup on change', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'pulse-proactive-'));
    const dataFile = join(tempDir, 'issues.json');
    await writeFile(dataFile, '[]', 'utf-8');

    const wakeups: string[] = [];
    const svc = new DesktopProactiveService({
      dataDir: tempDir,
      onWakeup: async ({ prompt }) => {
        wakeups.push(prompt);
        return { ok: true, sessionId: 'sess-1' };
      },
    });

    const trig = await svc.createTrigger({
      kind: 'heartbeat',
      title: '盯 auto-fix issue',
      prompt: 'Run issue-autofix skill',
      intervalMinutes: 5,
      probe: {
        kind: 'command',
        file: process.execPath,
        args: ['-e', `console.log(require('fs').readFileSync(${JSON.stringify(dataFile)}, 'utf8'))`],
        mode: 'on_change',
      },
    });
    expect(trig.intervalMinutes).toBe(5);

    // Run 1: baseline capture (0 token)
    const r1 = await svc.runTriggerNow(trig.id);
    expect(r1.ok).toBe(true);
    expect(r1.triggered).toBe(false);
    expect(wakeups).toHaveLength(0);

    // Run 2: unchanged (0 token)
    const r2 = await svc.runTriggerNow(trig.id);
    expect(r2.triggered).toBe(false);
    expect(wakeups).toHaveLength(0);

    // Run 3: issue list changed -> wakes agent
    await writeFile(dataFile, '[{"number":1420,"title":"Bug"}]', 'utf-8');
    const r3 = await svc.runTriggerNow(trig.id);
    expect(r3.ok).toBe(true);
    expect(r3.triggered).toBe(true);
    expect(wakeups).toHaveLength(1);
    expect(wakeups[0]).toContain('1420');
  });

  it('persists Today inbox items and executes one-click actions on resolve', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'pulse-proactive-inbox-'));
    const executed: string[] = [];
    const svc = new DesktopProactiveService({
      dataDir: tempDir,
      onWakeup: async ({ prompt }) => {
        executed.push(prompt);
        return { ok: true, sessionId: 'sess-merge' };
      },
    });

    const item = await svc.addInboxItem({
      title: 'Issue #1420 修复 PR #1421 已就绪',
      summary: 'CI 全绿，等你确认合并',
      bucket: 'needs-you',
      actions: [{ id: 'merge', label: '合并 PR', prompt: 'merge PR #1421', primary: true }],
    });
    const list1 = await svc.listInbox();
    expect(list1.items).toHaveLength(1);
    expect(list1.items[0].bucket).toBe('needs-you');

    const res = await svc.resolveInboxItem(item.id, { actionId: 'merge' });
    expect(res.ok).toBe(true);
    expect(executed).toHaveLength(1);
    expect(executed[0]).toContain('merge PR #1421');

    const list2 = await svc.listInbox();
    expect(list2.items[0].bucket).toBe('handled');
  });

  it('exposes all 6 proactive tools via createProactiveTools', () => {
    const expected = [
      'trigger_list',
      'trigger_create_heartbeat',
      'trigger_create_followup',
      'trigger_cancel',
      'inbox_list',
      'inbox_add_item',
    ];
    const tools = createProactiveTools('ws-demo');
    for (const name of expected) {
      expect(tools[name], `missing ${name}`).toBeDefined();
    }
    vi.restoreAllMocks();
  });
});
