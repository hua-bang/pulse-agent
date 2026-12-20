import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { conversationKeyId } from '../../../../../shared/conversation-runtime';
import type { AgentRequestContext, ChatImageAttachment, ChatRunInputMode } from '../../../types';

type Delivery = 'pending' | 'blocked' | 'sending' | 'held' | 'failed' | 'unknown' | 'checking';

interface Entry {
  id: number;
  mode: ChatRunInputMode;
  text: string;
  requestContext?: AgentRequestContext;
  attachments?: ChatImageAttachment[];
  status?: Delivery;
  runId?: string;
}

export interface QueuedInput extends Entry {
  retry?: (text: string) => Promise<void>;
  verify?: () => Promise<void>;
}

export type QueueOutcome = 'accepted' | 'blocked' | 'failed' | { unknown: string };

interface Queue {
  items: Entry[];
  stopping?: 'manual' | 'steer';
  paused?: boolean;
  steeringInputId?: number;
}

const empty: Queue = { items: [] };
const queues = new Map<string, Queue>();
const listeners = new Map<string, Set<() => void>>();
let nextId = 0;

function read(key: string) {
  return queues.get(key) ?? empty;
}

function publish(key: string, queue: Queue) {
  if (queue.items.length || queue.stopping || queue.paused) queues.set(key, queue);
  else queues.delete(key);
  listeners.get(key)?.forEach(listener => listener());
}

function holdPending(items: Entry[]): Entry[] {
  return items.map(item => item.status === 'pending' || item.status === 'blocked' ? { ...item, status: 'held' } : item);
}

// Terminal events can arrive while the surface is unmounted or before abort resolves.
export function pauseConversationQueue(key: string, stopped: boolean) {
  const queue = read(key);
  if (stopped && queue.steeringInputId !== undefined) return;
  if (queue.items.some(item => item.status === 'pending' || item.status === 'blocked')) {
    publish(key, { ...queue, items: holdPending(queue.items) });
  }
}

function isBusy(queue: Queue) {
  return Boolean(queue.stopping) || queue.items.some(item => item.status === 'sending' || item.status === 'checking' || item.status === 'blocked');
}

export function useChatRunQueue(options: {
  scopeKey: string;
  loading: boolean;
  busyElsewhere: boolean;
  abort: () => Promise<boolean>;
  getConversationSessionId: () => string | null | undefined;
  sendMessage: (text: string, context?: AgentRequestContext, attachments?: ChatImageAttachment[]) => Promise<QueueOutcome>;
  enqueue?: (text: string, context: AgentRequestContext, attachments?: ChatImageAttachment[]) => Promise<boolean | 'local'>;
  verifyDelivery?: (runId: string) => Promise<boolean>;
}) {
  const { abort, busyElsewhere, enqueue, getConversationSessionId, loading, scopeKey, sendMessage, verifyDelivery } = options;
  const sessionId = getConversationSessionId() ?? '';
  const key = conversationKeyId({ storeId: scopeKey, sessionId });
  const subscribe = useCallback((listener: () => void) => {
    const set = listeners.get(key) ?? new Set();
    listeners.set(key, set);
    set.add(listener);
    return () => {
      set.delete(listener);
      if (!set.size) listeners.delete(key);
    };
  }, [key]);
  const queue = useSyncExternalStore(subscribe, () => read(key), () => empty);

  useEffect(() => {
    if (!loading && queue.paused && read(key) === queue) {
      publish(key, { ...queue, paused: false });
    }
  }, [key, loading, queue]);

  const stop = useCallback(async (steer?: Entry) => {
    const current = read(key);
    if (!loading || !sessionId || current.stopping) return false;
    if (steer && (isBusy(current) || current.steeringInputId !== undefined)) return false;
    publish(key, {
      items: steer ? current.items : holdPending(current.items),
      stopping: steer ? 'steer' : 'manual',
      steeringInputId: steer?.id,
    });
    let confirmed = false;
    try {
      confirmed = await abort();
      return confirmed;
    } catch {
      return false;
    } finally {
      const items = read(key).items;
      if (steer && confirmed) {
        publish(key, {
          items: [{ ...steer, mode: 'steer' }, ...items.filter(item => item.id !== steer.id)],
          steeringInputId: steer.id,
        });
      } else {
        publish(key, { items: holdPending(items), paused: true });
      }
    }
  }, [abort, key, loading, sessionId]);

  const abortAndHoldQueue = useCallback(() => stop(), [stop]);

  const submitRunInput = useCallback(async (
    mode: ChatRunInputMode,
    text: string,
    requestContext?: AgentRequestContext,
    attachments?: ChatImageAttachment[],
  ) => {
    const current = read(key);
    if (!loading || busyElsewhere || (!text.trim() && !attachments?.length) || !sessionId || current.stopping || current.paused) return false;
    if (requestContext?.expectedConversationSessionId && requestContext.expectedConversationSessionId !== sessionId) return false;
    if (current.items.some(item => item.status === 'unknown' || item.status === 'checking')) return false;
    const context = { ...requestContext, expectedConversationSessionId: sessionId };
    if (mode === 'follow-up' && enqueue) {
      const receipt = await enqueue(text, context, attachments);
      if (receipt !== 'local') return receipt;
    }
    const entry: Entry = {
      id: ++nextId,
      mode,
      text,
      status: 'pending',
      requestContext: context,
      attachments,
    };
    if (mode === 'steer') return stop(entry);
    const latest = read(key);
    if (latest.stopping || latest.paused) return false;
    publish(key, { ...latest, items: [...latest.items, entry] });
    return true;
  }, [busyElsewhere, enqueue, key, loading, sessionId, stop]);

  const removeQueuedInput = useCallback((id: number) => {
    const current = read(key);
    const item = current.items.find(row => row.id === id);
    if (!item || item.status === 'sending' || item.status === 'checking' || current.stopping) return;
    publish(key, {
      ...current,
      steeringInputId: current.steeringInputId === id ? undefined : current.steeringInputId,
      items: current.items.filter(row => row.id !== id),
    });
  }, [key]);

  const steerQueuedInput = useCallback(async (id: number) => {
    const current = read(key);
    const item = current.items.find(row => row.id === id);
    if (item?.status !== 'pending' || current.steeringInputId !== undefined || busyElsewhere) return false;
    return stop(item);
  }, [busyElsewhere, key, stop]);

  const deliver = useCallback(async (item: Entry, text: string) => {
    const current = read(key);
    if ((!text.trim() && !item.attachments?.length) || loading || busyElsewhere || isBusy(current) || !current.items.includes(item)) return;
    if (current.items.some(row => row.status === 'unknown')) return;
    const sending: Entry = { ...item, text, status: 'sending' };
    publish(key, {
      items: current.items.map(row => row === item ? sending : row),
    });
    let outcome: QueueOutcome;
    try {
      outcome = item.attachments?.length
        ? await sendMessage(text, item.requestContext, item.attachments)
        : await sendMessage(text, item.requestContext);
    } catch {
      outcome = { unknown: '' };
    }
    const latest = read(key);
    const rest = latest.items.filter(row => row !== sending);
    if (outcome === 'accepted') {
      publish(key, { ...latest, items: rest });
      return;
    }
    if (outcome === 'blocked' && item.status === 'pending' && !latest.stopping && !latest.paused) {
      const blocked: Entry = { ...item, status: 'blocked' };
      publish(key, { items: latest.items.map(row => row === sending ? blocked : row) });
      window.setTimeout(() => {
        const next = read(key);
        if (next.items.includes(blocked)) {
          publish(key, { ...next, items: next.items.map(row => row === blocked ? item : row) });
        }
      }, 120);
      return;
    }
    const failed: Entry = typeof outcome === 'object'
      ? { ...sending, status: 'unknown', runId: outcome.unknown }
      : { ...sending, status: 'failed' };
    publish(key, {
      ...latest,
      items: holdPending(latest.items.map(row => row === sending ? failed : row)),
    });
  }, [busyElsewhere, key, loading, sendMessage]);

  useEffect(() => {
    const next = queue.items.find(item => item.status === 'pending');
    if (next) void deliver(next, next.text);
  }, [deliver, queue]);

  async function verify(item: Entry) {
    const current = read(key);
    if (!verifyDelivery || !item.runId || !current.items.includes(item) || isBusy(current)) return;
    const checking: Entry = { ...item, status: 'checking' };
    publish(key, { items: current.items.map(row => row === item ? checking : row) });
    const found = await verifyDelivery(item.runId).catch(() => false);
    const latest = read(key);
    publish(key, {
      ...latest,
      items: found ? latest.items.filter(row => row !== checking)
        : latest.items.map(row => row === checking ? item : row),
    });
  }

  const queuedInputs: QueuedInput[] = queue.items.map(item => {
    if (item.status === 'unknown' && item.runId && verifyDelivery) return { ...item, verify: () => verify(item) };
    if (item.status !== 'held' && item.status !== 'failed') return item;
    if (loading || busyElsewhere || isBusy(queue) || queue.items.some(row => row.status === 'unknown')) return item;
    return { ...item, retry: text => deliver(item, text) };
  });

  return {
    abortAndHoldQueue,
    queuedInputs,
    removeQueuedInput,
    steeringInputId: queue.steeringInputId,
    steerQueuedInput,
    submitRunInput,
    queueBlocked: Boolean(queue.stopping || queue.paused || busyElsewhere) || queue.items.some(item => item.status === 'unknown' || item.status === 'checking'),
  };
}
