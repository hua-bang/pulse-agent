import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { readJsonBody, sendJson } from './auth.js';
import type { AuthPrincipal } from './shares.js';

export type VpsInboxBucket = 'needs-you' | 'handled';
export type VpsInboxSource = 'heartbeat' | 'followup' | 'scheduled' | 'webhook';

export interface VpsInboxAction {
  id: string;
  label: string;
  prompt: string;
  primary?: boolean;
}

export interface VpsInboxItem {
  id: string;
  bucket: VpsInboxBucket;
  source: VpsInboxSource;
  sourceLabel: string;
  workspaceId: string;
  sessionId?: string;
  triggerId?: string;
  title: string;
  summary: string;
  createdAt: number;
  updatedAt: number;
  resolvedAt?: number;
  resolvedNote?: string;
  actions?: VpsInboxAction[];
}

export interface VpsQuietLogEntry {
  at: number;
  triggerId: string;
  title: string;
  detail: string;
}

export interface VpsInboxSnapshot {
  items: VpsInboxItem[];
  needsCount: number;
  quietCountToday: number;
  quietLogs: VpsQuietLogEntry[];
}

interface InboxStateFile {
  version: 1;
  items: VpsInboxItem[];
  quietLogs: VpsQuietLogEntry[];
}

const MAX_INBOX_ITEMS = 200;
const MAX_QUIET_LOGS = 100;

export interface VpsInboxController {
  getSnapshot: () => Promise<VpsInboxSnapshot>;
  addItem: (input: {
    bucket: VpsInboxBucket;
    source: VpsInboxSource;
    sourceLabel: string;
    workspaceId: string;
    sessionId?: string;
    triggerId?: string;
    title: string;
    summary: string;
    resolvedNote?: string;
    actions?: VpsInboxAction[];
  }) => Promise<VpsInboxItem>;
  recordQuietSkip: (input: { triggerId: string; title: string; detail: string }) => Promise<void>;
  resolveItem: (
    id: string,
    input: { note?: string; actionId?: string },
  ) => Promise<{ item: VpsInboxItem; actionOutcome?: string } | null>;
  removeItem: (id: string) => Promise<boolean>;
  handleRequest: (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    principal: AuthPrincipal,
  ) => Promise<boolean>;
}

function startOfLocalDayMs(nowMs: number): number {
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function createVpsInboxController(options: {
  dataDir: string;
  now?: () => number;
  onExecuteAction?: (
    item: VpsInboxItem,
    action: VpsInboxAction,
  ) => Promise<{ ok: boolean; note?: string; error?: string }>;
}): VpsInboxController {
  const now = options.now ?? (() => Date.now());
  const statePath = join(options.dataDir, 'agent-inbox.json');
  let queue: Promise<unknown> = Promise.resolve();

  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => undefined);
    return next;
  };

  const readState = async (): Promise<InboxStateFile> => {
    try {
      const raw = await readFile(statePath, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<InboxStateFile>;
      return {
        version: 1,
        items: Array.isArray(parsed.items) ? parsed.items : [],
        quietLogs: Array.isArray(parsed.quietLogs) ? parsed.quietLogs : [],
      };
    } catch {
      return { version: 1, items: [], quietLogs: [] };
    }
  };

  const writeState = async (state: InboxStateFile): Promise<void> => {
    await mkdir(dirname(statePath), { recursive: true });
    const tmp = `${statePath}.${randomUUID().slice(0, 8)}.tmp`;
    await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf-8');
    await rename(tmp, statePath);
  };

  const getSnapshot = async (): Promise<VpsInboxSnapshot> => {
    const state = await readState();
    const dayStart = startOfLocalDayMs(now());
    const needsCount = state.items.filter((i) => i.bucket === 'needs-you').length;
    const quietCountToday = state.quietLogs.filter((l) => l.at >= dayStart).length;
    return {
      items: state.items,
      needsCount,
      quietCountToday,
      quietLogs: state.quietLogs.slice(0, 30),
    };
  };

  const addItem: VpsInboxController['addItem'] = (input) =>
    enqueue(async () => {
      const state = await readState();
      const ts = now();
      const actions = input.actions
        ?.filter((a) => a && typeof a.label === 'string' && a.label.trim().length > 0)
        .slice(0, 4)
        .map((a, idx) => ({
          id: (a.id || `act-${idx + 1}`).trim(),
          label: a.label.trim().slice(0, 48),
          prompt: (a.prompt || a.label).trim().slice(0, 2000),
          ...(a.primary ? { primary: true } : {}),
        }));
      const item: VpsInboxItem = {
        id: `inb-${randomUUID().slice(0, 10)}`,
        bucket: input.bucket,
        source: input.source,
        sourceLabel: input.sourceLabel.trim().slice(0, 48) || input.source,
        workspaceId: input.workspaceId.trim() || '__global__',
        ...(input.sessionId ? { sessionId: input.sessionId.trim() } : {}),
        ...(input.triggerId ? { triggerId: input.triggerId.trim() } : {}),
        title: input.title.trim().slice(0, 140) || '后台事件',
        summary: input.summary.trim().slice(0, 1000),
        createdAt: ts,
        updatedAt: ts,
        ...(input.bucket === 'handled' ? { resolvedAt: ts } : {}),
        ...(input.resolvedNote ? { resolvedNote: input.resolvedNote.trim().slice(0, 240) } : {}),
        ...(actions && actions.length > 0 ? { actions } : {}),
      };
      state.items = [item, ...state.items].slice(0, MAX_INBOX_ITEMS);
      await writeState(state);
      return item;
    });

  const recordQuietSkip: VpsInboxController['recordQuietSkip'] = (input) =>
    enqueue(async () => {
      const state = await readState();
      const entry: VpsQuietLogEntry = {
        at: now(),
        triggerId: input.triggerId,
        title: input.title.trim().slice(0, 80),
        detail: input.detail.trim().slice(0, 200),
      };
      state.quietLogs = [entry, ...state.quietLogs].slice(0, MAX_QUIET_LOGS);
      await writeState(state);
    });

  const resolveItem: VpsInboxController['resolveItem'] = async (id, input) => {
    const pre = await enqueue(async () => {
      const state = await readState();
      const existing = state.items.find((i) => i.id === id);
      if (!existing) return null;
      const matchedAction = input.actionId
        ? existing.actions?.find((a) => a.id === input.actionId)
        : undefined;
      return { item: { ...existing }, action: matchedAction };
    });
    if (!pre) return null;

    let actionOutcome: string | undefined;
    let actionFailed = false;
    if (pre.action && options.onExecuteAction) {
      try {
        const res = await options.onExecuteAction(pre.item, pre.action);
        if (!res.ok) actionFailed = true;
        actionOutcome = res.ok
          ? res.note || `已执行「${pre.action.label}」`
          : `执行失败：${res.error || 'unknown error'}`;
      } catch (err) {
        actionFailed = true;
        actionOutcome = `执行失败：${err instanceof Error ? err.message : String(err)}`;
      }
    }

    return enqueue(async () => {
      const state = await readState();
      const idx = state.items.findIndex((i) => i.id === id);
      if (idx < 0) return null;
      const ts = now();
      const note =
        actionOutcome ||
        input.note?.trim() ||
        (pre.action ? `已确认「${pre.action.label}」` : '已处理');
      const cur = state.items[idx];
      const updated: VpsInboxItem = actionFailed
        ? {
            ...cur,
            updatedAt: ts,
            resolvedNote: note.slice(0, 240),
          }
        : {
            ...cur,
            bucket: 'handled',
            updatedAt: ts,
            resolvedAt: ts,
            resolvedNote: note.slice(0, 240),
            actions: undefined,
          };
      state.items[idx] = updated;
      await writeState(state);
      return { item: updated, ...(actionOutcome ? { actionOutcome } : {}) };
    });
  };

  const removeItem: VpsInboxController['removeItem'] = (id) =>
    enqueue(async () => {
      const state = await readState();
      const before = state.items.length;
      state.items = state.items.filter((i) => i.id !== id);
      if (state.items.length === before) return false;
      await writeState(state);
      return true;
    });

  const handleRequest: VpsInboxController['handleRequest'] = async (req, res, url, principal) => {
    if (url.pathname !== '/v1/inbox' && !url.pathname.startsWith('/v1/inbox/')) {
      return false;
    }
    if (principal.kind !== 'admin') {
      sendJson(res, 403, { ok: false, error: 'forbidden' });
      return true;
    }

    if (url.pathname === '/v1/inbox' && req.method === 'GET') {
      const snapshot = await getSnapshot();
      sendJson(res, 200, { ok: true, ...snapshot });
      return true;
    }

    const resolveMatch = /^\/v1\/inbox\/([^/]+)\/resolve$/.exec(url.pathname);
    if (resolveMatch && req.method === 'POST') {
      try {
        const id = decodeURIComponent(resolveMatch[1]);
        const body = await readJsonBody<{ note?: string; actionId?: string }>(req);
        const result = await resolveItem(id, body);
        if (!result) {
          sendJson(res, 404, { ok: false, error: 'Inbox item not found.' });
          return true;
        }
        sendJson(res, 200, { ok: true, ...result });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    const itemMatch = /^\/v1\/inbox\/([^/]+)$/.exec(url.pathname);
    if (itemMatch && req.method === 'DELETE') {
      const id = decodeURIComponent(itemMatch[1]);
      const removed = await removeItem(id);
      sendJson(res, removed ? 200 : 404, {
        ok: removed,
        ...(removed ? {} : { error: 'Not found' }),
      });
      return true;
    }

    sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    return true;
  };

  return {
    getSnapshot,
    addItem,
    recordQuietSkip,
    resolveItem,
    removeItem,
    handleRequest,
  };
}
