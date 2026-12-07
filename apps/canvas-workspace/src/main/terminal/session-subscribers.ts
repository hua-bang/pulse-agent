import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WebContents } from 'electron';

export async function writeWorkerPromptFile(dispatchId: string, prompt: string): Promise<string> {
  const targetFile = join(tmpdir(), `pulse-worker-${dispatchId}.md`);
  await writeFile(targetFile, prompt, 'utf-8');
  return targetFile;
}

export interface SessionLifecycleObserver {
  onData?: (data: string) => void;
  onExit?: (exitCode: number) => void;
}

const subscribersBySession = new Map<string, Set<WebContents>>();
const observersBySession = new Map<string, Set<SessionLifecycleObserver>>();
const backendOwnedSessions = new Set<string>();

export function markBackendOwnedSession(id: string): void {
  backendOwnedSessions.add(id);
}

export function isBackendOwnedSession(id: string): boolean {
  return backendOwnedSessions.has(id);
}

export function addSessionSubscriber(id: string, sender: WebContents): void {
  let set = subscribersBySession.get(id);
  if (!set) {
    set = new Set();
    subscribersBySession.set(id, set);
  }
  set.add(sender);
}

export function removeSessionSubscriber(id: string, sender: WebContents): void {
  const set = subscribersBySession.get(id);
  if (!set) return;
  set.delete(sender);
  if (set.size === 0) subscribersBySession.delete(id);
}

export function addSessionLifecycleObserver(
  id: string,
  observer: SessionLifecycleObserver,
): () => void {
  let set = observersBySession.get(id);
  if (!set) {
    set = new Set();
    observersBySession.set(id, set);
  }
  set.add(observer);
  return () => {
    const current = observersBySession.get(id);
    if (!current) return;
    current.delete(observer);
    if (current.size === 0) observersBySession.delete(id);
  };
}

export function sendSessionData(id: string, data: string): void {
  const set = subscribersBySession.get(id);
  if (set) {
    for (const win of set) {
      if (win.isDestroyed()) {
        set.delete(win);
        continue;
      }
      win.send(`pty:data:${id}`, data);
    }
  }
  const observers = observersBySession.get(id);
  if (observers) {
    for (const obs of observers) {
      try {
        obs.onData?.(data);
      } catch {
        /* isolate observer errors */
      }
    }
  }
}

export function sendSessionExit(id: string, exitCode: number): void {
  const set = subscribersBySession.get(id);
  if (set) {
    for (const win of set) {
      if (!win.isDestroyed()) win.send(`pty:exit:${id}`, exitCode);
    }
    subscribersBySession.delete(id);
  }
  const observers = observersBySession.get(id);
  if (observers) {
    for (const obs of observers) {
      try {
        obs.onExit?.(exitCode);
      } catch {
        /* isolate observer errors */
      }
    }
    observersBySession.delete(id);
  }
  backendOwnedSessions.delete(id);
}

export function clearSessionSubscribers(id: string): void {
  subscribersBySession.delete(id);
  observersBySession.delete(id);
  backendOwnedSessions.delete(id);
}
