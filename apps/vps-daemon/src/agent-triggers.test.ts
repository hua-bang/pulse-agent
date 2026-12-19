import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createVpsInboxController } from './agent-inbox.js';
import {
  createVpsTriggerController,
  MAX_TRIGGER_DEPTH,
  runCommandProbe,
  runHttpProbe,
} from './agent-triggers.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pulse-triggers-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('agent-inbox', () => {
  it('stores needs-you/handled items, tracks quiet skips, and executes resolve actions', async () => {
    const dataDir = await makeTempDir();
    let executedPrompt = '';
    const inbox = createVpsInboxController({
      dataDir,
      onExecuteAction: async (_item, action) => {
        executedPrompt = action.prompt;
        return { ok: true, note: 'Pushed fix branch' };
      },
    });

    const item = await inbox.addItem({
      bucket: 'needs-you',
      source: 'heartbeat',
      sourceLabel: 'Heartbeat · CI',
      workspaceId: 'pulse-agent',
      sessionId: 'trg-1',
      title: 'PR #1425 failed',
      summary: 'typecheck failed, patch ready',
      actions: [{ id: 'push', label: 'Push Fix', prompt: 'git push fix branch', primary: true }],
    });
    await inbox.recordQuietSkip({
      triggerId: 'trg-1',
      title: 'CI watch',
      detail: 'HTTP 304 Not Modified',
    });

    const before = await inbox.getSnapshot();
    expect(before.needsCount).toBe(1);
    expect(before.quietCountToday).toBe(1);
    expect(before.items[0].id).toBe(item.id);

    const resolved = await inbox.resolveItem(item.id, { actionId: 'push' });
    expect(resolved?.item.bucket).toBe('handled');
    expect(resolved?.item.resolvedNote).toBe('Pushed fix branch');
    expect(executedPrompt).toBe('git push fix branch');

    const after = await inbox.getSnapshot();
    expect(after.needsCount).toBe(0);
    expect(await inbox.removeItem(item.id)).toBe(true);
    expect((await inbox.getSnapshot()).items).toHaveLength(0);
  });
});

describe('agent-triggers probes', () => {
  it('handles HTTP ETag 304 and content-hash baseline/change detection with zero LLM wakeups when unchanged', async () => {
    let calls = 0;
    const mockFetch: typeof fetch = async (_url, init) => {
      calls += 1;
      const headers = new Headers(init?.headers as Record<string, string>);
      if (calls === 1) {
        return new Response('v1', { status: 200, headers: { etag: '"e1"' } });
      }
      if (calls === 2) {
        expect(headers.get('If-None-Match')).toBe('"e1"');
        return new Response(null, { status: 304, headers: { etag: '"e1"' } });
      }
      return new Response('v2-updated', { status: 200, headers: { etag: '"e2"' } });
    };

    const probe = {
      kind: 'http' as const,
      url: 'https://example.test/status',
      mode: 'on_change' as const,
    };
    const r1 = await runHttpProbe(probe, {}, mockFetch);
    expect(r1.triggered).toBe(false);
    expect(r1.etag).toBe('"e1"');
    expect(r1.hash).toBeTruthy();

    const r2 = await runHttpProbe(probe, { hash: r1.hash, etag: r1.etag }, mockFetch);
    expect(r2.triggered).toBe(false);
    expect(r2.detail).toContain('304');

    const r3 = await runHttpProbe(probe, { hash: r2.hash, etag: r2.etag }, mockFetch);
    expect(r3.triggered).toBe(true);
    expect(r3.excerpt).toContain('v2-updated');
  });

  it('runs non-blocking command probe safely via execFile', async () => {
    const dir = await makeTempDir();
    const okRes = await runCommandProbe(
      {
        kind: 'command',
        file: process.execPath,
        args: ['-e', 'console.log("ok")'],
        mode: 'on_nonzero',
      },
      {},
      dir,
    );
    expect(okRes.triggered).toBe(false);

    const failRes = await runCommandProbe(
      {
        kind: 'command',
        file: process.execPath,
        args: ['-e', 'console.error("boom"); process.exit(2)'],
        mode: 'on_nonzero',
      },
      {},
      dir,
    );
    expect(failRes.triggered).toBe(true);
    expect(failRes.excerpt).toContain('boom');
  });
});

describe('createVpsTriggerController', () => {
  it('runs one-shot followups once and auto-completes them, and enforces triggerDepth limit', async () => {
    const dataDir = await makeTempDir();
    let nowMs = 1_700_000_000_000;
    const fired: string[] = [];
    const ctrl = createVpsTriggerController({
      dataDir,
      defaultCwd: dataDir,
      now: () => nowMs,
      tickMs: 0,
      executeTrigger: async (trigger) => {
        fired.push(trigger.id);
        return { ok: true, sessionId: `sess-${trigger.id}` };
      },
    });

    const fu = await ctrl.createTrigger({
      kind: 'followup',
      title: 'Check PR CI',
      prompt: 'Check CI status',
      delayMinutes: 5,
    });
    expect(fu.maxRuns).toBe(1);
    expect(fu.enabled).toBe(true);

    // Not due yet
    await ctrl.runDueTriggers();
    expect(fired).toHaveLength(0);

    // Advance 5 minutes -> fires once and auto-completes
    nowMs += 5 * 60_000;
    await ctrl.runDueTriggers();
    expect(fired).toEqual([fu.id]);

    const list = await ctrl.listTriggers();
    expect(list[0].enabled).toBe(false);
    expect(list[0].status).toBe('completed');
    expect(list[0].runCount).toBe(1);

    // Depth limit guard prevents recursive trigger chaining
    await expect(
      ctrl.createTrigger({
        kind: 'followup',
        title: 'Too deep',
        prompt: 'loop',
        delayMinutes: 1,
        triggerDepth: MAX_TRIGGER_DEPTH,
      }),
    ).rejects.toThrow(/depth limit/i);

    ctrl.close();
  });

  it('skips LLM silently on unchanged heartbeat probe and enforces cooldown after firing', async () => {
    const dataDir = await makeTempDir();
    let nowMs = 1_700_000_000_000;
    let body = 'healthy';
    let llmCalls = 0;
    let quietSkips = 0;

    const ctrl = createVpsTriggerController({
      dataDir,
      defaultCwd: dataDir,
      now: () => nowMs,
      tickMs: 0,
      fetchImpl: async () => new Response(body, { status: 200 }),
      onQuietSkip: async () => {
        quietSkips += 1;
      },
      executeTrigger: async () => {
        llmCalls += 1;
        return { ok: true };
      },
    });

    const hb = await ctrl.createTrigger({
      kind: 'heartbeat',
      title: 'API watch',
      prompt: 'Inspect change',
      intervalMinutes: 1,
      cooldownSec: 300,
      probe: { kind: 'http', url: 'https://intranet.test/health', mode: 'on_change' },
    });

    // Baseline check (1st run) -> silent skip
    nowMs += 60_000;
    await ctrl.runDueTriggers();
    expect(llmCalls).toBe(0);
    expect(quietSkips).toBe(1);

    // Changed -> fires LLM
    body = 'degraded';
    nowMs += 60_000;
    await ctrl.runDueTriggers();
    expect(llmCalls).toBe(1);

    // Changed again within 300s cooldown -> skipped silently without losing the new hash
    body = 'degraded-more';
    nowMs += 60_000;
    await ctrl.runDueTriggers();
    expect(llmCalls).toBe(1);
    expect(quietSkips).toBe(2);

    // Once cooldown expires, the previously suppressed change still fires
    nowMs += 300_000;
    await ctrl.runDueTriggers();
    expect(llmCalls).toBe(2);

    expect(await ctrl.removeTrigger(hb.id)).toBe(true);
    ctrl.close();
  });

  it('recovers persisted running triggers after daemon restart and detects HEAD validator changes', async () => {
    const dataDir = await makeTempDir();
    let nowMs = 1_700_000_000_000;
    let etag = '"v1"';
    let calls = 0;

    // Seed a persisted trigger stuck in status="running" (simulating crash mid-run)
    const { writeFile } = await import('node:fs/promises');
    await writeFile(
      join(dataDir, 'agent-triggers.json'),
      JSON.stringify({
        version: 1,
        triggers: [
          {
            id: 'trg-stale',
            kind: 'followup',
            title: 'Recovered followup',
            prompt: 'Check status',
            workspaceId: '__global__',
            intervalMinutes: 5,
            enabled: true,
            cooldownSec: 0,
            maxRuns: 1,
            triggerDepth: 0,
            createdAt: nowMs - 600_000,
            updatedAt: nowMs - 600_000,
            nextCheckAt: nowMs - 60_000,
            runCount: 0,
            quietSkipCount: 0,
            status: 'running',
          },
        ],
      }),
    );

    const ctrl = createVpsTriggerController({
      dataDir,
      defaultCwd: dataDir,
      now: () => nowMs,
      tickMs: 0,
      executeTrigger: async () => {
        calls += 1;
        return { ok: true };
      },
    });
    await ctrl.runDueTriggers();
    expect(calls).toBe(1);
    ctrl.close();

    // HEAD probe detects changed ETag validator even with empty body
    const headFetch: typeof fetch = async () =>
      new Response(null, { status: 200, headers: { etag } });
    const p1 = await runHttpProbe(
      { kind: 'http', url: 'https://intranet.test/head', method: 'HEAD', mode: 'on_change' },
      {},
      headFetch,
    );
    expect(p1.triggered).toBe(false);
    etag = '"v2"';
    const p2 = await runHttpProbe(
      { kind: 'http', url: 'https://intranet.test/head', method: 'HEAD', mode: 'on_change' },
      { hash: p1.hash, etag: p1.etag },
      headFetch,
    );
    expect(p2.triggered).toBe(true);
  });

  it('replaces earlier pending follow-ups in the same session and cancels them when the user resumes', async () => {
    const dataDir = await makeTempDir();
    const nowMs = 1_700_000_000_000;
    const ctrl = createVpsTriggerController({
      dataDir,
      defaultCwd: dataDir,
      now: () => nowMs,
      tickMs: 0,
      executeTrigger: async () => ({ ok: true }),
    });

    const first = await ctrl.createTrigger({
      kind: 'followup',
      title: 'Check H5 build',
      prompt: 'Check H5 build status',
      workspaceId: 'ws-1',
      sessionId: 'sess-1',
      delayMinutes: 5,
    });
    const otherSession = await ctrl.createTrigger({
      kind: 'followup',
      title: 'Check other session',
      prompt: 'Check other session status',
      workspaceId: 'ws-1',
      sessionId: 'sess-2',
      delayMinutes: 5,
    });
    const heartbeat = await ctrl.createTrigger({
      kind: 'heartbeat',
      title: 'Service health',
      prompt: 'Inspect service',
      workspaceId: 'ws-1',
      sessionId: 'sess-1',
      intervalMinutes: 10,
      probe: { kind: 'http', url: 'https://intranet.test/health', mode: 'on_error' },
    });

    // Registering a second follow-up for (ws-1, sess-1) supersedes the first one only
    const second = await ctrl.createTrigger({
      kind: 'followup',
      title: 'Confirm MR #1443 deploy',
      prompt: 'Check Cloudflare deploy',
      workspaceId: 'ws-1',
      sessionId: 'sess-1',
      delayMinutes: 5,
    });

    const afterReplace = await ctrl.listTriggers();
    const idsAfterReplace = afterReplace.map((t) => t.id);
    expect(idsAfterReplace).not.toContain(first.id);
    expect(idsAfterReplace).toContain(second.id);
    expect(idsAfterReplace).toContain(otherSession.id);
    expect(idsAfterReplace).toContain(heartbeat.id);

    // Cancelling session follow-ups removes only pending follow-ups for (ws-1, sess-1)
    const cancelled = await ctrl.cancelSessionFollowups('ws-1', 'sess-1');
    expect(cancelled).toBe(1);

    const afterCancel = await ctrl.listTriggers();
    const idsAfterCancel = afterCancel.map((t) => t.id);
    expect(idsAfterCancel).not.toContain(second.id);
    expect(idsAfterCancel).toContain(otherSession.id);
    expect(idsAfterCancel).toContain(heartbeat.id);

    ctrl.close();
  });

  it('defers due follow-ups while the target session is busy and fires once idle', async () => {
    const dataDir = await makeTempDir();
    let nowMs = 1_700_000_000_000;
    let busy = true;
    const fired: string[] = [];

    const ctrl = createVpsTriggerController({
      dataDir,
      defaultCwd: dataDir,
      now: () => nowMs,
      tickMs: 0,
      isSessionBusy: (ws, sid) => busy && ws === 'ws-1' && sid === 'sess-1',
      executeTrigger: async (trigger) => {
        fired.push(trigger.id);
        return { ok: true, sessionId: trigger.sessionId };
      },
    });

    const fu = await ctrl.createTrigger({
      kind: 'followup',
      title: 'Recheck deploy',
      prompt: 'Verify deploy',
      workspaceId: 'ws-1',
      sessionId: 'sess-1',
      delayMinutes: 2,
    });

    // Due at +2 min, but session is still busy -> deferred by 60s instead of queueing
    nowMs += 2 * 60_000;
    await ctrl.runDueTriggers();
    expect(fired).toHaveLength(0);
    const deferred = (await ctrl.listTriggers()).find((t) => t.id === fu.id);
    expect(deferred?.status).toBe('idle');
    expect(deferred?.enabled).toBe(true);
    expect(deferred?.runCount).toBe(0);
    expect(deferred?.lastDetail).toBe('Deferred: target session busy');
    expect(deferred?.nextCheckAt).toBe(nowMs + 60_000);

    // Session becomes idle and 60s passes -> fires once and completes
    busy = false;
    nowMs += 60_000;
    await ctrl.runDueTriggers();
    expect(fired).toEqual([fu.id]);
    const done = (await ctrl.listTriggers()).find((t) => t.id === fu.id);
    expect(done?.status).toBe('completed');
    expect(done?.enabled).toBe(false);
    expect(done?.runCount).toBe(1);

    ctrl.close();
  });
});
