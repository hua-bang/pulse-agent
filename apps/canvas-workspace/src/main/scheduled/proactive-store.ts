import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type {
  ProactiveInboxAction,
  ProactiveInboxBucket,
  ProactiveInboxItem,
  ProactiveInboxSource,
  ProactiveQuietLog,
  ProactiveTrigger,
  ProactiveTriggerProbe,
} from '../../shared/proactive';

const DEFAULT_DATA_DIR = join(homedir(), '.pulse-canvas');
const MAX_INBOX_ITEMS = 120;
const MAX_QUIET_LOGS = 60;
const TICK_INTERVAL_MS = 30_000;

interface InboxFileState {
  version: 1;
  items: ProactiveInboxItem[];
  quietLogs: ProactiveQuietLog[];
}

interface TriggerFileState {
  version: 1;
  triggers: ProactiveTrigger[];
}

interface ProbeEvalResult {
  triggered: boolean;
  detail: string;
  nextHash?: string;
  nextEtag?: string;
  snippet?: string;
}

export type ProactiveWakeupFn = (params: {
  workspaceId: string;
  sessionId?: string;
  prompt: string;
  title: string;
}) => Promise<{ ok: boolean; sessionId?: string; error?: string }>;

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function clampMinutes(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.round(value)));
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2), 'utf-8');
  await rename(tmp, filePath);
}

async function readJsonFile<T>(filePath: string, fallback: T): Promise<T> {
  try {
    const raw = await readFile(filePath, 'utf-8');
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function runSafeCommand(
  file: string,
  args: string[],
  cwd: string | undefined,
  timeoutMs: number,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { cwd, timeout: timeoutMs, maxBuffer: 512 * 1024, env: process.env },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ exitCode: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
          return;
        }
        const code = typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1;
        resolve({
          exitCode: code,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? err.message ?? ''),
        });
      },
    );
  });
}

export async function evaluateProactiveProbe(
  probe: ProactiveTriggerProbe,
  prevHash?: string,
  prevEtag?: string,
): Promise<ProbeEvalResult> {
  const timeoutMs = Math.max(1000, Math.min(30_000, probe.timeoutMs ?? 12_000));
  if (probe.kind === 'http') {
    const method = probe.method === 'HEAD' ? 'HEAD' : 'GET';
    const headers: Record<string, string> = { ...(probe.headers ?? {}) };
    if (probe.mode === 'on_change' && prevEtag) headers['If-None-Match'] = prevEtag;
    try {
      const res = await fetch(probe.url, { method, headers, signal: AbortSignal.timeout(timeoutMs) });
      if (res.status === 304) return { triggered: false, detail: 'HTTP 304 Not Modified', nextHash: prevHash, nextEtag: prevEtag };
      const etag = res.headers.get('etag') ?? undefined;
      const bodyText = method === 'HEAD'
        ? [etag, res.headers.get('last-modified'), res.headers.get('content-length')].filter(Boolean).join('|')
        : await res.text();
      const hash = sha256(`${res.status}:${bodyText}`);
      if (probe.mode === 'on_error') {
        const failed = !res.ok;
        return { triggered: failed, detail: `HTTP ${res.status}`, nextHash: hash, nextEtag: etag, snippet: failed ? bodyText.slice(0, 600) : undefined };
      }
      if (probe.mode === 'match_regex') {
        const re = new RegExp(probe.matchRegex || '.');
        const matched = re.test(bodyText);
        return { triggered: matched, detail: matched ? `HTTP ${res.status} matched` : `HTTP ${res.status} no match`, nextHash: hash, nextEtag: etag, snippet: matched ? bodyText.slice(0, 600) : undefined };
      }
      const changed = prevHash !== undefined && prevHash !== hash;
      return { triggered: changed, detail: changed ? `HTTP ${res.status} changed` : `HTTP ${res.status} unchanged`, nextHash: hash, nextEtag: etag, snippet: changed ? bodyText.slice(0, 600) : undefined };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { triggered: probe.mode === 'on_error', detail: `HTTP error: ${msg}`, snippet: msg };
    }
  }

  const res = await runSafeCommand(probe.file, probe.args ?? [], probe.cwd, timeoutMs);
  const combined = `${res.stdout}${res.stderr ? `\n${res.stderr}` : ''}`.trim();
  const hash = sha256(`${res.exitCode}:${combined}`);
  if (probe.mode === 'on_nonzero') {
    const failed = res.exitCode !== 0;
    return { triggered: failed, detail: `exit ${res.exitCode}`, nextHash: hash, snippet: failed ? combined.slice(0, 800) : undefined };
  }
  if (probe.mode === 'match_regex') {
    const re = new RegExp(probe.matchRegex || '.');
    const matched = re.test(combined);
    return { triggered: matched, detail: matched ? `exit ${res.exitCode} matched` : `exit ${res.exitCode} no match`, nextHash: hash, snippet: matched ? combined.slice(0, 800) : undefined };
  }
  const changed = prevHash !== undefined && prevHash !== hash;
  return { triggered: changed, detail: changed ? 'output changed' : 'output unchanged', nextHash: hash, snippet: changed ? combined.slice(0, 800) : undefined };
}

export class DesktopProactiveService {
  private readonly inboxPath: string;
  private readonly triggersPath: string;
  private readonly onWakeup?: ProactiveWakeupFn;
  private readonly activeIds = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(options: { dataDir?: string; onWakeup?: ProactiveWakeupFn } = {}) {
    const dir = options.dataDir ?? DEFAULT_DATA_DIR;
    this.inboxPath = join(dir, 'proactive-inbox.json');
    this.triggersPath = join(dir, 'proactive-triggers.json');
    this.onWakeup = options.onWakeup;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(fn, fn);
    this.writeChain = run.then(() => undefined, () => undefined);
    return run;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.runDueTriggers();
    }, TICK_INTERVAL_MS);
    void this.runDueTriggers();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  async listInbox(): Promise<{
    items: ProactiveInboxItem[];
    quietCountToday: number;
    quietLogs: ProactiveQuietLog[];
  }> {
    const state = await readJsonFile<InboxFileState>(this.inboxPath, { version: 1, items: [], quietLogs: [] });
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const dayMs = startOfDay.getTime();
    const quietCountToday = state.quietLogs.filter((l) => l.at >= dayMs).length;
    return { items: state.items, quietCountToday, quietLogs: state.quietLogs };
  }

  async addInboxItem(input: {
    bucket?: ProactiveInboxBucket;
    source?: ProactiveInboxSource;
    sourceLabel?: string;
    workspaceId?: string;
    sessionId?: string;
    triggerId?: string;
    title: string;
    summary: string;
    actions?: ProactiveInboxAction[];
  }): Promise<ProactiveInboxItem> {
    return this.enqueue(async () => {
      const state = await readJsonFile<InboxFileState>(this.inboxPath, { version: 1, items: [], quietLogs: [] });
      const now = Date.now();
      const item: ProactiveInboxItem = {
        id: `inb-${randomUUID().slice(0, 8)}`,
        bucket: input.bucket ?? 'needs-you',
        source: input.source ?? 'heartbeat',
        sourceLabel: input.sourceLabel || (input.source === 'followup' ? '跟进' : '巡检'),
        workspaceId: input.workspaceId || '__global_chat__',
        sessionId: input.sessionId,
        triggerId: input.triggerId,
        title: input.title.trim(),
        summary: input.summary.trim(),
        createdAt: now,
        updatedAt: now,
        actions: input.actions?.length ? input.actions : undefined,
      };
      state.items = [item, ...state.items].slice(0, MAX_INBOX_ITEMS);
      await atomicWriteJson(this.inboxPath, state);
      return item;
    });
  }

  async recordQuietSkip(triggerId: string, title: string, detail: string): Promise<void> {
    await this.enqueue(async () => {
      const state = await readJsonFile<InboxFileState>(this.inboxPath, { version: 1, items: [], quietLogs: [] });
      state.quietLogs = [{ at: Date.now(), triggerId, title, detail }, ...state.quietLogs].slice(0, MAX_QUIET_LOGS);
      await atomicWriteJson(this.inboxPath, state);
    });
  }

  async resolveInboxItem(id: string, payload?: { actionId?: string; note?: string }): Promise<{ ok: boolean; actionOutcome?: string; error?: string }> {
    const state = await readJsonFile<InboxFileState>(this.inboxPath, { version: 1, items: [], quietLogs: [] });
    const item = state.items.find((i) => i.id === id);
    if (!item) return { ok: false, error: 'Inbox item not found' };

    let outcome = payload?.note || '已确认';
    if (payload?.actionId && item.actions) {
      const action = item.actions.find((a) => a.id === payload.actionId);
      if (action && this.onWakeup) {
        const res = await this.onWakeup({
          workspaceId: item.workspaceId,
          sessionId: item.sessionId,
          title: item.title,
          prompt: `用户在「今日」收件箱点击了操作「${action.label}」：\n${action.prompt}\n\n请直接执行并汇报结果。`,
        });
        if (!res.ok) return { ok: false, error: res.error || 'Action failed' };
        outcome = `已执行：${action.label}`;
      }
    }

    await this.enqueue(async () => {
      const fresh = await readJsonFile<InboxFileState>(this.inboxPath, { version: 1, items: [], quietLogs: [] });
      fresh.items = fresh.items.map((i) =>
        i.id === id ? { ...i, bucket: 'handled', resolvedAt: Date.now(), updatedAt: Date.now(), resolvedNote: outcome, actions: undefined } : i,
      );
      await atomicWriteJson(this.inboxPath, fresh);
    });
    return { ok: true, actionOutcome: outcome };
  }

  async deleteInboxItem(id: string): Promise<boolean> {
    return this.enqueue(async () => {
      const state = await readJsonFile<InboxFileState>(this.inboxPath, { version: 1, items: [], quietLogs: [] });
      const before = state.items.length;
      state.items = state.items.filter((i) => i.id !== id);
      if (state.items.length === before) return false;
      await atomicWriteJson(this.inboxPath, state);
      return true;
    });
  }

  async listTriggers(): Promise<ProactiveTrigger[]> {
    const state = await readJsonFile<TriggerFileState>(this.triggersPath, { version: 1, triggers: [] });
    return state.triggers;
  }

  async createTrigger(input: {
    kind: 'heartbeat' | 'followup';
    title: string;
    prompt: string;
    workspaceId?: string;
    sessionId?: string;
    intervalMinutes?: number;
    delayMinutes?: number;
    cooldownMinutes?: number;
    expiresInMinutes?: number;
    probe?: ProactiveTriggerProbe;
  }): Promise<ProactiveTrigger> {
    return this.enqueue(async () => {
      const state = await readJsonFile<TriggerFileState>(this.triggersPath, { version: 1, triggers: [] });
      const now = Date.now();
      const intervalMinutes = clampMinutes(input.intervalMinutes ?? (input.kind === 'followup' ? input.delayMinutes ?? 5 : 15), 1, 1440);
      const delayMs = input.kind === 'followup' ? clampMinutes(input.delayMinutes ?? intervalMinutes, 1, 10_080) * 60_000 : intervalMinutes * 60_000;
      const trigger: ProactiveTrigger = {
        id: `trg-${randomUUID().slice(0, 8)}`,
        kind: input.kind,
        title: input.title.trim(),
        prompt: input.prompt.trim(),
        workspaceId: input.workspaceId || '__global_chat__',
        sessionId: input.sessionId,
        intervalMinutes,
        cooldownMinutes: clampMinutes(input.cooldownMinutes ?? 0, 0, 1440),
        enabled: true,
        probe: input.probe,
        nextRunAt: now + delayMs,
        status: 'idle',
        expiresAt: input.expiresInMinutes ? now + clampMinutes(input.expiresInMinutes, 1, 43_200) * 60_000 : undefined,
        createdAt: now,
        updatedAt: now,
      };
      state.triggers = [trigger, ...state.triggers];
      await atomicWriteJson(this.triggersPath, state);
      return trigger;
    });
  }

  async patchTrigger(
    id: string,
    patch: { enabled?: boolean; intervalMinutes?: number; title?: string; prompt?: string },
  ): Promise<ProactiveTrigger | null> {
    return this.enqueue(async () => {
      const state = await readJsonFile<TriggerFileState>(this.triggersPath, { version: 1, triggers: [] });
      const found = state.triggers.find((t) => t.id === id);
      if (!found) return null;
      if (typeof patch.enabled === 'boolean') found.enabled = patch.enabled;
      if (typeof patch.intervalMinutes === 'number') found.intervalMinutes = clampMinutes(patch.intervalMinutes, 1, 1440);
      if (typeof patch.title === 'string' && patch.title.trim()) found.title = patch.title.trim();
      if (typeof patch.prompt === 'string' && patch.prompt.trim()) found.prompt = patch.prompt.trim();
      found.updatedAt = Date.now();
      await atomicWriteJson(this.triggersPath, state);
      return found;
    });
  }

  async deleteTrigger(id: string): Promise<boolean> {
    return this.enqueue(async () => {
      const state = await readJsonFile<TriggerFileState>(this.triggersPath, { version: 1, triggers: [] });
      const before = state.triggers.length;
      state.triggers = state.triggers.filter((t) => t.id !== id);
      if (state.triggers.length === before) return false;
      await atomicWriteJson(this.triggersPath, state);
      return true;
    });
  }

  async runTriggerNow(id: string): Promise<{ ok: boolean; triggered: boolean; detail: string; error?: string }> {
    if (this.activeIds.has(id)) return { ok: false, triggered: false, detail: 'already running', error: 'Trigger is already running' };
    this.activeIds.add(id);
    try {
      const list = await this.listTriggers();
      const target = list.find((t) => t.id === id);
      if (!target) return { ok: false, triggered: false, detail: 'not found', error: 'Trigger not found' };

      const now = Date.now();
      let triggered = true;
      let detail = 'scheduled followup';
      let nextHash = target.lastHash;
      let nextEtag = target.lastEtag;
      let snippet: string | undefined;

      if (target.probe) {
        const evalRes = await evaluateProactiveProbe(target.probe, target.lastHash, target.lastEtag);
        triggered = evalRes.triggered;
        detail = evalRes.detail;
        nextHash = evalRes.nextHash;
        nextEtag = evalRes.nextEtag;
        snippet = evalRes.snippet;
      }

      const inCooldown =
        triggered && target.cooldownMinutes > 0 && typeof target.lastTriggeredAt === 'number'
        && now - target.lastTriggeredAt < target.cooldownMinutes * 60_000;

      if (!triggered || inCooldown) {
        await this.recordQuietSkip(target.id, target.title, inCooldown ? `${detail} (cooldown)` : detail);
        await this.enqueue(async () => {
          const state = await readJsonFile<TriggerFileState>(this.triggersPath, { version: 1, triggers: [] });
          const cur = state.triggers.find((t) => t.id === id);
          if (!cur) return;
          cur.lastRunAt = now;
          cur.lastDetail = detail;
          if (!inCooldown) {
            cur.lastHash = nextHash;
            cur.lastEtag = nextEtag;
          }
          cur.nextRunAt = now + cur.intervalMinutes * 60_000;
          cur.status = 'idle';
          cur.updatedAt = now;
          await atomicWriteJson(this.triggersPath, state);
        });
        return { ok: true, triggered: false, detail };
      }

      let runSessionId = target.lastSessionId || target.sessionId;
      let runError: string | undefined;
      if (this.onWakeup) {
        const wakePrompt = [
          `[Proactive ${target.kind === 'heartbeat' ? 'Heartbeat' : 'Follow-up'}] ${target.title}`,
          snippet ? `\nProbe output:\n${snippet}` : '',
          `\nInstructions:\n${target.prompt}`,
          '\nIf the user needs to approve or decide, call `inbox_add_item` with bucket="needs-you" and concise actions.',
        ].join('\n');
        const wakeRes = await this.onWakeup({
          workspaceId: target.workspaceId,
          sessionId: runSessionId,
          title: target.title,
          prompt: wakePrompt,
        });
        if (wakeRes.ok) runSessionId = wakeRes.sessionId || runSessionId;
        else runError = wakeRes.error;
      }

      await this.enqueue(async () => {
        const state = await readJsonFile<TriggerFileState>(this.triggersPath, { version: 1, triggers: [] });
        const cur = state.triggers.find((t) => t.id === id);
        if (!cur) return;
        cur.lastRunAt = now;
        cur.lastTriggeredAt = now;
        cur.lastHash = nextHash;
        cur.lastEtag = nextEtag;
        cur.lastDetail = detail;
        cur.lastError = runError;
        cur.lastSessionId = runSessionId;
        cur.status = cur.kind === 'followup' ? 'completed' : 'idle';
        if (cur.kind === 'followup') cur.enabled = false;
        cur.nextRunAt = now + cur.intervalMinutes * 60_000;
        cur.updatedAt = now;
        await atomicWriteJson(this.triggersPath, state);
      });

      return { ok: !runError, triggered: true, detail, ...(runError ? { error: runError } : {}) };
    } finally {
      this.activeIds.delete(id);
    }
  }

  async runDueTriggers(): Promise<void> {
    const now = Date.now();
    const triggers = await this.listTriggers();
    for (const t of triggers) {
      if (!t.enabled || this.activeIds.has(t.id)) continue;
      if (t.expiresAt && now >= t.expiresAt) {
        await this.patchTrigger(t.id, { enabled: false });
        continue;
      }
      if (now >= t.nextRunAt) {
        void this.runTriggerNow(t.id);
      }
    }
  }
}
