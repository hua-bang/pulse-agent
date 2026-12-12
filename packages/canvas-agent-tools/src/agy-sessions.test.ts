import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildAgySessionCaptureHookCommand,
  detectNewAgySession,
  ensureAgySessionCaptureHook,
  findAgySessionByToken,
  pruneStaleAgyHookCaptures,
  PULSE_AGY_CAPTURE_DIR_ENV,
  PULSE_AGY_CAPTURE_TOKEN_ENV,
  PULSE_AGY_SESSION_CAPTURE_HOOK_NAME,
  readAgySessionBaseline,
} from './agy-sessions';

const runShHook = (
  command: string,
  stdinPayload: string,
  env: Record<string, string | undefined>,
): Promise<{ stdout: string; code: number }> =>
  new Promise((resolve) => {
    const child = execFile(
      'sh',
      ['-c', command],
      { env: { ...process.env, ...env } },
      (error, stdout) => {
        const code = error && typeof (error as { code?: unknown }).code === 'number'
          ? (error as { code: number }).code
          : error
            ? 1
            : 0;
        resolve({ stdout, code });
      },
    );
    child.stdin?.end(stdinPayload);
  });

describe('agy-sessions (Plan A disk diff + Plan B SessionStart hook)', () => {
  let rootDir = '';
  const prevEnv: Record<string, string | undefined> = {};

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'pulse-agy-sessions-'));
    for (const key of ['AGY_CLI_HOME', 'AGY_HOOKS_PATH', PULSE_AGY_CAPTURE_DIR_ENV]) {
      prevEnv[key] = process.env[key];
    }
    process.env.AGY_CLI_HOME = join(rootDir, 'antigravity-cli');
    process.env.AGY_HOOKS_PATH = join(rootDir, 'config', 'hooks.json');
    process.env[PULSE_AGY_CAPTURE_DIR_ENV] = join(rootDir, 'captures');
  });

  afterEach(async () => {
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(rootDir, { recursive: true, force: true });
  });

  it('installs the SessionStart hook without clobbering existing user hooks and respects enabled: false', async () => {
    const hooksPath = process.env.AGY_HOOKS_PATH!;
    await mkdir(join(rootDir, 'config'), { recursive: true });
    await writeFile(
      hooksPath,
      JSON.stringify({
        'user-lint': {
          PostToolUse: [{ matcher: 'run_command', hooks: [{ command: 'echo ok' }] }],
        },
      }),
      'utf8',
    );

    const first = await ensureAgySessionCaptureHook();
    expect(first).toEqual({ installed: true, hooksPath });

    const parsed = JSON.parse(await readFile(hooksPath, 'utf8')) as Record<string, unknown>;
    expect(parsed['user-lint']).toBeDefined();
    expect(parsed[PULSE_AGY_SESSION_CAPTURE_HOOK_NAME]).toEqual({
      SessionStart: [
        {
          type: 'command',
          command: buildAgySessionCaptureHookCommand(),
          timeout: 5,
        },
      ],
    });

    const second = await ensureAgySessionCaptureHook();
    expect(second).toEqual({ installed: true, unchanged: true, hooksPath });

    // Respect explicit user opt-out.
    parsed[PULSE_AGY_SESSION_CAPTURE_HOOK_NAME] = { enabled: false, SessionStart: [] };
    await writeFile(hooksPath, JSON.stringify(parsed), 'utf8');
    const optedOut = await ensureAgySessionCaptureHook();
    expect(optedOut).toEqual({ installed: false, hooksPath, reason: 'disabled-by-user' });
  });

  it('refuses to overwrite malformed user hooks.json', async () => {
    const hooksPath = process.env.AGY_HOOKS_PATH!;
    await mkdir(join(rootDir, 'config'), { recursive: true });
    await writeFile(hooksPath, '{ not valid json', 'utf8');

    const result = await ensureAgySessionCaptureHook();
    expect(result).toEqual({ installed: false, hooksPath, reason: 'invalid-hooks-json' });
    expect(await readFile(hooksPath, 'utf8')).toBe('{ not valid json');
  });

  it('executes the POSIX SessionStart hook safely: no-op without token, rejects traversal, captures valid token', async () => {
    const command = buildAgySessionCaptureHookCommand();
    const captureDir = process.env[PULSE_AGY_CAPTURE_DIR_ENV]!;
    const payload = JSON.stringify({
      hookEventName: 'SessionStart',
      conversationId: '11111111-2222-4333-8444-555555555555',
      cwd: '/repo/project',
      transcriptPath: '/home/u/.gemini/antigravity-cli/brain/11111111-2222-4333-8444-555555555555/.system_generated/logs/transcript.jsonl',
    });

    const noToken = await runShHook(command, payload, {
      [PULSE_AGY_CAPTURE_TOKEN_ENV]: '',
      [PULSE_AGY_CAPTURE_DIR_ENV]: captureDir,
    });
    expect(noToken).toEqual({ stdout: '{}', code: 0 });
    expect(existsSync(captureDir)).toBe(false);

    const traversal = await runShHook(command, payload, {
      [PULSE_AGY_CAPTURE_TOKEN_ENV]: '../escape',
      [PULSE_AGY_CAPTURE_DIR_ENV]: captureDir,
    });
    expect(traversal).toEqual({ stdout: '{}', code: 0 });
    expect(existsSync(join(rootDir, 'escape.json'))).toBe(false);

    const token = 'tok_node1_12345678';
    const captured = await runShHook(command, payload, {
      [PULSE_AGY_CAPTURE_TOKEN_ENV]: token,
      [PULSE_AGY_CAPTURE_DIR_ENV]: captureDir,
    });
    expect(captured).toEqual({ stdout: '{}', code: 0 });
    expect(existsSync(join(captureDir, `${token}.json`))).toBe(true);

    const found = await findAgySessionByToken({ token });
    expect(found.session?.id).toBe('11111111-2222-4333-8444-555555555555');
    expect(found.session?.cwd).toBe('/repo/project');
    expect(found.session?.source).toBe('hook');
    // Consumed by default.
    expect(existsSync(join(captureDir, `${token}.json`))).toBe(false);
    expect(await findAgySessionByToken({ token })).toEqual({});
  });

  it('prunes stale capture files while keeping fresh ones', async () => {
    const captureDir = process.env[PULSE_AGY_CAPTURE_DIR_ENV]!;
    await mkdir(captureDir, { recursive: true });
    const oldFile = join(captureDir, 'stale_token_1234.json');
    const freshFile = join(captureDir, 'fresh_token_1234.json');
    await writeFile(oldFile, '{}', 'utf8');
    await writeFile(freshFile, '{}', 'utf8');
    const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1_000);
    await utimes(oldFile, oldTime, oldTime);

    await pruneStaleAgyHookCaptures(24 * 60 * 60 * 1_000);
    expect(existsSync(oldFile)).toBe(false);
    expect(existsSync(freshFile)).toBe(true);
  });

  it('detects a single new AGY session from brain/ or last_conversations.json and refuses ambiguity', async () => {
    const cliDir = process.env.AGY_CLI_HOME!;
    const brainDir = join(cliDir, 'brain');
    const convDir = join(cliDir, 'conversations');
    const cacheDir = join(cliDir, 'cache');
    await mkdir(brainDir, { recursive: true });
    await mkdir(convDir, { recursive: true });
    await mkdir(cacheDir, { recursive: true });

    const oldId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const newId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const secondNewId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    await mkdir(join(brainDir, oldId));
    await writeFile(
      join(cacheDir, 'last_conversations.json'),
      JSON.stringify({ '/repo/app': oldId }),
      'utf8',
    );

    const baseline = await readAgySessionBaseline('/repo/app/');
    expect(baseline).toEqual({ sessionIds: [oldId], lastConversationId: oldId });

    const launchStartedAtMs = Date.now();

    // Nothing new yet.
    expect(await detectNewAgySession({
      baselineIds: baseline.sessionIds,
      baselineLastConversationId: baseline.lastConversationId,
      launchStartedAtMs,
      cwd: '/repo/app',
    })).toEqual({});

    // A new conversation created in a DIFFERENT directory (not matching /repo/app in last_conversations.json)
    // must NOT be bound to /repo/app.
    const foreignId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    await mkdir(join(brainDir, foreignId));
    await writeFile(
      join(cacheDir, 'last_conversations.json'),
      JSON.stringify({ '/repo/app': oldId, '/repo/other': foreignId }),
      'utf8',
    );
    expect(await detectNewAgySession({
      baselineIds: baseline.sessionIds,
      baselineLastConversationId: baseline.lastConversationId,
      launchStartedAtMs,
      cwd: '/repo/app',
    })).toEqual({});

    // Now test a clean single session in /repo/app (with foreignId already in baseline).
    const baselineWithForeign = await readAgySessionBaseline('/repo/app');

    // New conversation appears in last_conversations.json + conversations/<id>.db.
    await writeFile(join(convDir, `${newId}.db`), '', 'utf8');
    await writeFile(
      join(cacheDir, 'last_conversations.json'),
      JSON.stringify({ '/repo/app': newId, '/repo/other': foreignId }),
      'utf8',
    );
    const single = await detectNewAgySession({
      baselineIds: baselineWithForeign.sessionIds,
      baselineLastConversationId: baselineWithForeign.lastConversationId,
      launchStartedAtMs,
      cwd: '/repo/app',
    });
    expect(single.session?.id).toBe(newId);
    expect(single.session?.source).toBe('last-cache');

    // A second concurrent conversation appears -> ambiguous, refuse to guess.
    await mkdir(join(brainDir, secondNewId));
    const ambiguous = await detectNewAgySession({
      baselineIds: baselineWithForeign.sessionIds,
      baselineLastConversationId: baselineWithForeign.lastConversationId,
      launchStartedAtMs,
      cwd: '/repo/app',
    });
    expect(ambiguous).toEqual({ ambiguous: true });
  });
});
