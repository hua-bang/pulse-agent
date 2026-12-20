/**
 * Lets a surface that learns about a running turn from outside the turn
 * stream (a shared VPS chat-room event) ask the conversation's stream hook to
 * attach. Requests per session are throttled: room events arrive several
 * times per second, and attach guards duplicates but still costs an IPC call.
 */
type AttachListener = (storeId: string, sessionId: string) => void;

const ATTACH_REQUEST_INTERVAL_MS = 3_000;
const listeners = new Set<AttachListener>();
const lastRequestAt = new Map<string, { runId: string; at: number }>();

export function requestConversationAttach(storeId: string, sessionId: string, runId: string): void {
  const now = Date.now();
  const key = JSON.stringify([storeId, sessionId]);
  const last = lastRequestAt.get(key);
  if (last?.runId === runId && now - last.at < ATTACH_REQUEST_INTERVAL_MS) return;
  lastRequestAt.set(key, { runId, at: now });
  for (const listener of [...listeners]) listener(storeId, sessionId);
}

export function onConversationAttachRequest(listener: AttachListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
