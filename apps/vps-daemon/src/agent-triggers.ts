import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { readJsonBody, sendJson } from './auth.js';
import type { AuthPrincipal } from './shares.js';

export const MAX_TRIGGER_DEPTH = 2;

export type VpsTriggerKind = 'heartbeat' | 'followup';

export type VpsTriggerProbe =
  | {
      kind: 'http';
      url: string;
      method?: 'GET' | 'HEAD';
      headers?: Record<string, string>;
      mode: 'on_change' | 'on_error' | 'match_regex';
      matchRegex?: string;
      timeoutMs?: number;
    }
  | {
      kind: 'command';
      file: string;
      args?: string[];
      cwd?: string;
      mode: 'on_nonzero' | 'on_change' | 'match_regex';
      matchRegex?: string;
      timeoutMs?: number;
    };

export interface VpsTriggerProbeResult {
  triggered: boolean;
  detail: string;
  excerpt?: string;
  hash?: string;
  etag?: string;
}

export interface VpsTrigger {
  id: string;
  kind: VpsTriggerKind;
  title: string;
  prompt: string;
  workspaceId: string;
  sessionId?: string;
  intervalMinutes: number;
  probe?: VpsTriggerProbe;
  enabled: boolean;
  cooldownSec: number;
  maxRuns?: number;
  expiresAt?: number;
  triggerDepth: number;
  createdAt: number;
  updatedAt: number;
  nextCheckAt: number;
  lastCheckedAt?: number;
  lastTriggeredAt?: number;
  lastHash?: string;
  lastEtag?: string;
  lastDetail?: string;
  lastError?: string;
  lastSessionId?: string;
  runCount: number;
  quietSkipCount: number;
  status: 'idle' | 'running' | 'completed' | 'expired';
}

interface TriggerStateFile {
  version: 1;
  triggers: VpsTrigger[];
}

export interface CreateVpsTriggerInput {
  kind: VpsTriggerKind;
  title: string;
  prompt: string;
  workspaceId?: string;
  sessionId?: string;
  intervalMinutes?: number;
  delayMinutes?: number;
  probe?: VpsTriggerProbe;
  enabled?: boolean;
  cooldownSec?: number;
  maxRuns?: number;
  expiresAt?: number;
  triggerDepth?: number;
}

export interface VpsTriggerController {
  listTriggers: () => Promise<VpsTrigger[]>;
  createTrigger: (input: CreateVpsTriggerInput) => Promise<VpsTrigger>;
  updateTrigger: (
    id: string,
    patch: Partial<
      Pick<VpsTrigger, 'title' | 'prompt' | 'enabled' | 'intervalMinutes' | 'cooldownSec' | 'probe'>
    >,
  ) => Promise<VpsTrigger | null>;
  removeTrigger: (id: string) => Promise<boolean>;
  cancelSessionFollowups: (workspaceId: string, sessionId: string) => Promise<number>;
  runTriggerNow: (id: string) => Promise<{
    ok: boolean;
    triggered: boolean;
    detail: string;
    trigger?: VpsTrigger;
    error?: string;
  }>;
  runDueTriggers: () => Promise<void>;
  handleRequest: (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    principal: AuthPrincipal,
  ) => Promise<boolean>;
  close: () => void;
}

const TICK_MS = 30_000;
const BUSY_DEFER_MS = 60_000;
const MIN_INTERVAL_MINUTES = 1;
const MAX_INTERVAL_MINUTES = 7 * 24 * 60;
const MAX_EXCERPT_CHARS = 2000;

function clampInterval(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(MAX_INTERVAL_MINUTES, Math.max(MIN_INTERVAL_MINUTES, Math.round(value)));
}

function clampTimeout(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(30_000, Math.max(1_000, Math.round(value)));
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 24);
}

function testRegexSafe(pattern: string | undefined, text: string): boolean {
  if (!pattern) return false;
  try {
    return new RegExp(pattern, 'i').test(text);
  } catch {
    return false;
  }
}

export async function runHttpProbe(
  probe: Extract<VpsTriggerProbe, { kind: 'http' }>,
  prev: { hash?: string; etag?: string },
  fetchImpl: typeof fetch = fetch,
): Promise<VpsTriggerProbeResult> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(probe.url);
  } catch {
    return { triggered: false, detail: 'Invalid probe URL' };
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return { triggered: false, detail: 'Only http/https probe URLs are allowed' };
  }

  const controller = new AbortController();
  const timeoutMs = clampTimeout(probe.timeoutMs, 10_000);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const headers: Record<string, string> = { ...(probe.headers ?? {}) };
  if (probe.mode === 'on_change' && prev.etag) {
    headers['If-None-Match'] = prev.etag;
  }

  try {
    const res = await fetchImpl(parsedUrl.toString(), {
      method: probe.method === 'HEAD' ? 'HEAD' : 'GET',
      headers,
      signal: controller.signal,
    });
    const etag = res.headers.get('etag') ?? prev.etag;

    if (res.status === 304) {
      return {
        triggered: false,
        detail: 'HTTP 304 Not Modified',
        hash: prev.hash,
        etag,
      };
    }

    const body = probe.method === 'HEAD' ? '' : (await res.text()).slice(0, 64_000);
    const validators =
      probe.method === 'HEAD'
        ? `${etag ?? ''}:${res.headers.get('last-modified') ?? ''}:${res.headers.get('content-length') ?? ''}`
        : '';
    const hash = sha256(`${res.status}:${validators}:${body}`);
    const excerpt = body.slice(0, MAX_EXCERPT_CHARS);

    if (probe.mode === 'on_error') {
      const failed = res.status >= 400;
      return {
        triggered: failed,
        detail: failed ? `HTTP ${res.status}` : `HTTP ${res.status} OK`,
        ...(failed ? { excerpt } : {}),
        hash,
        etag,
      };
    }

    if (probe.mode === 'match_regex') {
      const matched = testRegexSafe(probe.matchRegex, body);
      return {
        triggered: matched,
        detail: matched
          ? `HTTP ${res.status} matched /${probe.matchRegex}/`
          : `HTTP ${res.status} no match`,
        ...(matched ? { excerpt } : {}),
        hash,
        etag,
      };
    }

    // on_change: record baseline silently on first check
    if (!prev.hash) {
      return {
        triggered: false,
        detail: `HTTP ${res.status} baseline recorded`,
        hash,
        etag,
      };
    }
    const changed = hash !== prev.hash;
    return {
      triggered: changed,
      detail: changed ? `HTTP ${res.status} content changed` : `HTTP ${res.status} unchanged`,
      ...(changed ? { excerpt } : {}),
      hash,
      etag,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isErrMode = probe.mode === 'on_error';
    return {
      triggered: isErrMode,
      detail: `HTTP error: ${msg}`,
      ...(isErrMode ? { excerpt: msg } : {}),
      hash: prev.hash,
      etag: prev.etag,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function runCommandProbe(
  probe: Extract<VpsTriggerProbe, { kind: 'command' }>,
  prev: { hash?: string },
  defaultCwd: string,
): Promise<VpsTriggerProbeResult> {
  const file = probe.file.trim();
  if (!file) {
    return Promise.resolve({ triggered: false, detail: 'Empty command file' });
  }
  const args = Array.isArray(probe.args) ? probe.args.map(String) : [];
  const cwd = probe.cwd?.trim() || defaultCwd;
  const timeout = clampTimeout(probe.timeoutMs, 15_000);

  return new Promise<VpsTriggerProbeResult>((resolve) => {
    execFile(
      file,
      args,
      { cwd, timeout, maxBuffer: 512 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        const combined = [stdout, stderr].filter(Boolean).join('\n').trim();
        const excerpt = combined.slice(0, MAX_EXCERPT_CHARS);
        const exitCode = err
          ? typeof (err as NodeJS.ErrnoException).code === 'number'
            ? Number((err as NodeJS.ErrnoException).code)
            : 1
          : 0;
        const hash = sha256(`${exitCode}:${combined}`);

        if (probe.mode === 'on_nonzero') {
          const failed = exitCode !== 0;
          resolve({
            triggered: failed,
            detail: failed ? `Command exited ${exitCode}` : 'Command exited 0',
            ...(failed ? { excerpt: excerpt || err?.message || `exit ${exitCode}` } : {}),
            hash,
          });
          return;
        }

        if (probe.mode === 'match_regex') {
          const matched = testRegexSafe(probe.matchRegex, combined);
          resolve({
            triggered: matched,
            detail: matched ? `Command matched /${probe.matchRegex}/` : 'Command output no match',
            ...(matched ? { excerpt } : {}),
            hash,
          });
          return;
        }

        if (!prev.hash) {
          resolve({ triggered: false, detail: 'Command baseline recorded', hash });
          return;
        }
        const changed = hash !== prev.hash;
        resolve({
          triggered: changed,
          detail: changed ? 'Command output changed' : 'Command output unchanged',
          ...(changed ? { excerpt } : {}),
          hash,
        });
      },
    );
  });
}

export function createVpsTriggerController(options: {
  dataDir: string;
  defaultCwd: string;
  executeTrigger: (
    trigger: VpsTrigger,
    probeResult: VpsTriggerProbeResult,
  ) => Promise<{ ok: boolean; sessionId?: string; error?: string }>;
  isSessionBusy?: (workspaceId: string, sessionId: string) => boolean;
  onQuietSkip?: (trigger: VpsTrigger, detail: string) => Promise<void>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  tickMs?: number;
}): VpsTriggerController {
  const now = options.now ?? (() => Date.now());
  const statePath = join(options.dataDir, 'agent-triggers.json');
  const activeIds = new Set<string>();
  let queue: Promise<unknown> = Promise.resolve();
  let closed = false;

  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => undefined);
    return next;
  };

  const readState = async (): Promise<TriggerStateFile> => {
    try {
      const raw = await readFile(statePath, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<TriggerStateFile>;
      return {
        version: 1,
        triggers: Array.isArray(parsed.triggers) ? parsed.triggers : [],
      };
    } catch {
      return { version: 1, triggers: [] };
    }
  };

  const writeState = async (state: TriggerStateFile): Promise<void> => {
    await mkdir(dirname(statePath), { recursive: true });
    const tmp = `${statePath}.${randomUUID().slice(0, 8)}.tmp`;
    await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf-8');
    await rename(tmp, statePath);
  };

  const listTriggers = async (): Promise<VpsTrigger[]> => (await readState()).triggers;

  const createTrigger: VpsTriggerController['createTrigger'] = (input) =>
    enqueue(async () => {
      const depth = typeof input.triggerDepth === 'number' ? input.triggerDepth : 0;
      if (depth >= MAX_TRIGGER_DEPTH) {
        throw new Error(
          `Trigger depth limit (${MAX_TRIGGER_DEPTH}) reached; cannot chain further triggers.`,
        );
      }
      const state = await readState();
      const ts = now();
      const isFollowup = input.kind === 'followup';
      const intervalMinutes = clampInterval(
        isFollowup ? (input.delayMinutes ?? input.intervalMinutes) : input.intervalMinutes,
        isFollowup ? 5 : 30,
      );
      const maxRuns = input.maxRuns ?? (isFollowup ? 1 : undefined);
      const cooldownSec =
        typeof input.cooldownSec === 'number' && input.cooldownSec >= 0
          ? Math.round(input.cooldownSec)
          : isFollowup
            ? 0
            : 120;

      const workspaceId = input.workspaceId?.trim() || '__global__';
      const sessionId = input.sessionId?.trim() || undefined;
      const trigger: VpsTrigger = {
        id: `trg-${randomUUID().slice(0, 10)}`,
        kind: input.kind,
        title: input.title.trim().slice(0, 120) || (isFollowup ? '延迟回访' : '心跳巡检'),
        prompt: input.prompt.trim().slice(0, 4000),
        workspaceId,
        ...(sessionId ? { sessionId } : {}),
        intervalMinutes,
        ...(input.probe ? { probe: input.probe } : {}),
        enabled: input.enabled ?? true,
        cooldownSec,
        ...(maxRuns !== undefined ? { maxRuns } : {}),
        ...(typeof input.expiresAt === 'number' ? { expiresAt: input.expiresAt } : {}),
        triggerDepth: depth,
        createdAt: ts,
        updatedAt: ts,
        nextCheckAt: ts + intervalMinutes * 60_000,
        runCount: 0,
        quietSkipCount: 0,
        status: 'idle',
      };
      // Keep at most one pending follow-up per session so repeated registrations
      // supersede earlier ones instead of piling up in the session queue.
      const remaining =
        isFollowup && sessionId
          ? state.triggers.filter(
              (t) =>
                !(
                  t.kind === 'followup' &&
                  t.enabled &&
                  !activeIds.has(t.id) &&
                  t.workspaceId === workspaceId &&
                  t.sessionId === sessionId
                ),
            )
          : state.triggers;
      state.triggers = [trigger, ...remaining];
      await writeState(state);
      return trigger;
    });

  const updateTrigger: VpsTriggerController['updateTrigger'] = (id, patch) =>
    enqueue(async () => {
      const state = await readState();
      const idx = state.triggers.findIndex((t) => t.id === id);
      if (idx < 0) return null;
      const cur = state.triggers[idx];
      const ts = now();
      const nextInterval =
        patch.intervalMinutes !== undefined
          ? clampInterval(patch.intervalMinutes, cur.intervalMinutes)
          : cur.intervalMinutes;
      const updated: VpsTrigger = {
        ...cur,
        ...(patch.title !== undefined
          ? { title: patch.title.trim().slice(0, 120) || cur.title }
          : {}),
        ...(patch.prompt !== undefined
          ? { prompt: patch.prompt.trim().slice(0, 4000) || cur.prompt }
          : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(patch.cooldownSec !== undefined
          ? { cooldownSec: Math.max(0, Math.round(patch.cooldownSec)) }
          : {}),
        ...(patch.probe !== undefined ? { probe: patch.probe } : {}),
        intervalMinutes: nextInterval,
        nextCheckAt:
          patch.intervalMinutes !== undefined || patch.enabled === true
            ? ts + nextInterval * 60_000
            : cur.nextCheckAt,
        updatedAt: ts,
      };
      state.triggers[idx] = updated;
      await writeState(state);
      return updated;
    });

  const removeTrigger: VpsTriggerController['removeTrigger'] = (id) =>
    enqueue(async () => {
      const state = await readState();
      const before = state.triggers.length;
      state.triggers = state.triggers.filter((t) => t.id !== id);
      if (state.triggers.length === before) return false;
      await writeState(state);
      return true;
    });

  const cancelSessionFollowups: VpsTriggerController['cancelSessionFollowups'] = (
    workspaceId,
    sessionId,
  ) =>
    enqueue(async () => {
      const normalizedWs = workspaceId.trim() || '__global__';
      const normalizedSession = sessionId.trim();
      if (!normalizedSession) return 0;
      const state = await readState();
      const before = state.triggers.length;
      state.triggers = state.triggers.filter(
        (t) =>
          !(
            t.kind === 'followup' &&
            t.enabled &&
            !activeIds.has(t.id) &&
            t.workspaceId === normalizedWs &&
            t.sessionId === normalizedSession
          ),
      );
      const removed = before - state.triggers.length;
      if (removed > 0) await writeState(state);
      return removed;
    });

  const evaluateAndExecute = async (
    id: string,
    forceBypassCooldown: boolean,
  ): Promise<{
    ok: boolean;
    triggered: boolean;
    detail: string;
    trigger?: VpsTrigger;
    error?: string;
  }> => {
    if (activeIds.has(id)) {
      return {
        ok: false,
        triggered: false,
        detail: 'Trigger already running',
        error: 'already_running',
      };
    }
    activeIds.add(id);
    try {
      const snapshot = await enqueue(async () => {
        const state = await readState();
        const idx = state.triggers.findIndex((t) => t.id === id);
        if (idx < 0) return null;
        const cur = state.triggers[idx];
        const ts = now();
        if (cur.expiresAt && ts >= cur.expiresAt) {
          state.triggers[idx] = { ...cur, enabled: false, status: 'expired', updatedAt: ts };
          await writeState(state);
          return { expired: true as const, trigger: state.triggers[idx] };
        }
        state.triggers[idx] = { ...cur, status: 'running', lastCheckedAt: ts, updatedAt: ts };
        await writeState(state);
        return { expired: false as const, trigger: state.triggers[idx] };
      });

      if (!snapshot) {
        return { ok: false, triggered: false, detail: 'Trigger not found', error: 'not_found' };
      }
      if (snapshot.expired) {
        return { ok: true, triggered: false, detail: 'Trigger expired', trigger: snapshot.trigger };
      }

      const trigger = snapshot.trigger;
      if (
        !forceBypassCooldown &&
        trigger.kind === 'followup' &&
        trigger.sessionId &&
        options.isSessionBusy?.(trigger.workspaceId, trigger.sessionId)
      ) {
        const tsBusy = now();
        const detail = 'Deferred: target session busy';
        const updated = await enqueue(async () => {
          const state = await readState();
          const idx = state.triggers.findIndex((t) => t.id === id);
          if (idx < 0) return undefined;
          const cur = state.triggers[idx];
          state.triggers[idx] = {
            ...cur,
            status: 'idle',
            lastDetail: detail,
            nextCheckAt: tsBusy + BUSY_DEFER_MS,
            updatedAt: tsBusy,
          };
          await writeState(state);
          return state.triggers[idx];
        });
        return { ok: true, triggered: false, detail, trigger: updated };
      }
      let probeResult: VpsTriggerProbeResult;
      if (trigger.probe?.kind === 'http') {
        probeResult = await runHttpProbe(
          trigger.probe,
          { hash: trigger.lastHash, etag: trigger.lastEtag },
          options.fetchImpl,
        );
      } else if (trigger.probe?.kind === 'command') {
        probeResult = await runCommandProbe(
          trigger.probe,
          { hash: trigger.lastHash },
          options.defaultCwd,
        );
      } else {
        probeResult = {
          triggered: true,
          detail: trigger.kind === 'followup' ? 'Scheduled follow-up due' : 'Interval due',
        };
      }

      const tsAfterProbe = now();
      const inCooldown =
        !forceBypassCooldown &&
        probeResult.triggered &&
        trigger.cooldownSec > 0 &&
        typeof trigger.lastTriggeredAt === 'number' &&
        tsAfterProbe - trigger.lastTriggeredAt < trigger.cooldownSec * 1000;

      if (!probeResult.triggered || inCooldown) {
        const detail = inCooldown ? `Cooldown active (${probeResult.detail})` : probeResult.detail;
        const updated = await enqueue(async () => {
          const state = await readState();
          const idx = state.triggers.findIndex((t) => t.id === id);
          if (idx < 0) return undefined;
          const cur = state.triggers[idx];
          state.triggers[idx] = {
            ...cur,
            status: 'idle',
            lastDetail: detail,
            ...(!inCooldown && probeResult.hash ? { lastHash: probeResult.hash } : {}),
            ...(!inCooldown && probeResult.etag ? { lastEtag: probeResult.etag } : {}),
            quietSkipCount: cur.quietSkipCount + 1,
            nextCheckAt: tsAfterProbe + cur.intervalMinutes * 60_000,
            updatedAt: tsAfterProbe,
          };
          await writeState(state);
          return state.triggers[idx];
        });
        if (options.onQuietSkip && updated) {
          await options.onQuietSkip(updated, detail).catch(() => undefined);
        }
        return { ok: true, triggered: false, detail, trigger: updated };
      }

      const execRes = await options.executeTrigger(trigger, probeResult);
      const tsDone = now();
      const updated = await enqueue(async () => {
        const state = await readState();
        const idx = state.triggers.findIndex((t) => t.id === id);
        if (idx < 0) return undefined;
        const cur = state.triggers[idx];
        const nextRunCount = cur.runCount + 1;
        const completed = cur.maxRuns !== undefined && nextRunCount >= cur.maxRuns;
        state.triggers[idx] = {
          ...cur,
          status: completed ? 'completed' : 'idle',
          enabled: completed ? false : cur.enabled,
          runCount: nextRunCount,
          lastTriggeredAt: tsDone,
          lastDetail: probeResult.detail,
          lastError: execRes.ok ? undefined : execRes.error || 'Trigger run failed',
          ...(execRes.sessionId ? { lastSessionId: execRes.sessionId } : {}),
          ...(probeResult.hash ? { lastHash: probeResult.hash } : {}),
          ...(probeResult.etag ? { lastEtag: probeResult.etag } : {}),
          nextCheckAt: tsDone + cur.intervalMinutes * 60_000,
          updatedAt: tsDone,
        };
        await writeState(state);
        return state.triggers[idx];
      });
      return {
        ok: execRes.ok,
        triggered: true,
        detail: probeResult.detail,
        trigger: updated,
        ...(execRes.error ? { error: execRes.error } : {}),
      };
    } finally {
      activeIds.delete(id);
    }
  };

  const runTriggerNow: VpsTriggerController['runTriggerNow'] = (id) => evaluateAndExecute(id, true);

  const runDueTriggers: VpsTriggerController['runDueTriggers'] = async () => {
    if (closed) return;
    const ts = now();
    const list = await listTriggers();
    const due = list.filter((t) => t.enabled && t.nextCheckAt <= ts && !activeIds.has(t.id));
    for (const item of due) {
      if (closed) break;
      await evaluateAndExecute(item.id, false).catch(() => undefined);
    }
  };

  const tickInterval = options.tickMs ?? TICK_MS;
  const timer =
    tickInterval > 0
      ? setInterval(() => {
          void runDueTriggers();
        }, tickInterval)
      : null;
  timer?.unref?.();

  const handleRequest: VpsTriggerController['handleRequest'] = async (req, res, url, principal) => {
    if (url.pathname !== '/v1/triggers' && !url.pathname.startsWith('/v1/triggers/')) {
      return false;
    }
    if (principal.kind !== 'admin') {
      sendJson(res, 403, { ok: false, error: 'forbidden' });
      return true;
    }

    if (url.pathname === '/v1/triggers' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, triggers: await listTriggers() });
      return true;
    }

    if (url.pathname === '/v1/triggers' && req.method === 'POST') {
      try {
        const body = await readJsonBody<CreateVpsTriggerInput>(req);
        if (!body.kind || (body.kind !== 'heartbeat' && body.kind !== 'followup')) {
          sendJson(res, 400, { ok: false, error: 'kind must be "heartbeat" or "followup".' });
          return true;
        }
        if (!body.prompt?.trim()) {
          sendJson(res, 400, { ok: false, error: 'prompt is required.' });
          return true;
        }
        const trigger = await createTrigger(body);
        sendJson(res, 200, { ok: true, trigger });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    const runMatch = /^\/v1\/triggers\/([^/]+)\/run$/.exec(url.pathname);
    if (runMatch && req.method === 'POST') {
      const id = decodeURIComponent(runMatch[1]);
      const result = await runTriggerNow(id);
      sendJson(res, result.error === 'not_found' ? 404 : 200, result);
      return true;
    }

    const itemMatch = /^\/v1\/triggers\/([^/]+)$/.exec(url.pathname);
    if (itemMatch && req.method === 'PATCH') {
      try {
        const id = decodeURIComponent(itemMatch[1]);
        const body = await readJsonBody<Partial<VpsTrigger>>(req);
        const trigger = await updateTrigger(id, body);
        if (!trigger) {
          sendJson(res, 404, { ok: false, error: 'Trigger not found.' });
          return true;
        }
        sendJson(res, 200, { ok: true, trigger });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    if (itemMatch && req.method === 'DELETE') {
      const id = decodeURIComponent(itemMatch[1]);
      const removed = await removeTrigger(id);
      sendJson(res, removed ? 200 : 404, {
        ok: removed,
        ...(removed ? {} : { error: 'Trigger not found.' }),
      });
      return true;
    }

    sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    return true;
  };

  return {
    listTriggers,
    createTrigger,
    updateTrigger,
    removeTrigger,
    cancelSessionFollowups,
    runTriggerNow,
    runDueTriggers,
    handleRequest,
    close: () => {
      closed = true;
      if (timer) clearInterval(timer);
    },
  };
}
