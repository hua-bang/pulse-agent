import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WebContents } from 'electron';

export async function writeWorkerPromptFile(dispatchId: string, prompt: string): Promise<string> {
  const targetFile = join(tmpdir(), `pulse-worker-${dispatchId}.md`);
  await writeFile(targetFile, prompt, 'utf-8');
  return targetFile;
}

const subscribersBySession = new Map<string, Set<WebContents>>();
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

export function sendSessionData(id: string, data: string): void {
  const set = subscribersBySession.get(id);
  if (!set) return;
  for (const win of set) {
    if (win.isDestroyed()) {
      set.delete(win);
      continue;
    }
    win.send(`pty:data:${id}`, data);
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
  backendOwnedSessions.delete(id);
}

export function clearSessionSubscribers(id: string): void {
  subscribersBySession.delete(id);
  backendOwnedSessions.delete(id);
}
