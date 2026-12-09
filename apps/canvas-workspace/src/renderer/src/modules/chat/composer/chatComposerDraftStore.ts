import type { ChatImageAttachment } from '../../../types';

export interface ChatComposerDraft {
  input: string;
  html: string;
  attachments: ChatImageAttachment[];
}

type DraftUpdater = (
  previous: ChatComposerDraft,
) => ChatComposerDraft;

const STORAGE_KEY = 'pulse-canvas:composer-drafts:v1';
const MAX_PERSISTED_DRAFTS = 30;
const MAX_DRAFT_CHARS = 20_000;

interface PersistedDraftEntry {
  input: string;
  html: string;
  updatedAt: number;
}

const drafts = new Map<string, ChatComposerDraft>();
const listeners = new Map<string, Set<() => void>>();
let persistTimer: number | null = null;
let hydratedFromStorage = false;

const emptyDraft = (): ChatComposerDraft => ({
  input: '',
  html: '',
  attachments: [],
});

function loadPersistedDrafts(): Record<string, PersistedDraftEntry> {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return {};
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, PersistedDraftEntry>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function hydrateOnce(): void {
  if (hydratedFromStorage) return;
  hydratedFromStorage = true;
  const persisted = loadPersistedDrafts();
  for (const [key, entry] of Object.entries(persisted)) {
    if (!entry || typeof entry.input !== 'string' || !entry.input.trim()) continue;
    if (!drafts.has(key)) {
      drafts.set(key, {
        input: entry.input,
        html: typeof entry.html === 'string' ? entry.html : '',
        attachments: [],
      });
    }
  }
}

function flushPersistedDrafts(): void {
  persistTimer = null;
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    const entries: Array<[string, PersistedDraftEntry]> = [];
    const now = Date.now();
    for (const [key, draft] of drafts.entries()) {
      if (!draft.input.trim()) continue;
      if (draft.input.length > MAX_DRAFT_CHARS) continue;
      entries.push([
        key,
        {
          input: draft.input,
          html: draft.html.length <= MAX_DRAFT_CHARS * 2 ? draft.html : '',
          updatedAt: now,
        },
      ]);
    }
    const trimmed = entries.slice(-MAX_PERSISTED_DRAFTS);
    if (trimmed.length === 0) {
      window.localStorage.removeItem(STORAGE_KEY);
      return;
    }
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(trimmed)));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

function schedulePersist(): void {
  if (typeof window === 'undefined') return;
  if (persistTimer !== null) window.clearTimeout(persistTimer);
  persistTimer = window.setTimeout(flushPersistedDrafts, 250);
}

export const getChatComposerDraft = (scopeId: string): ChatComposerDraft => {
  hydrateOnce();
  const current = drafts.get(scopeId);
  if (current) return current;
  const next = emptyDraft();
  drafts.set(scopeId, next);
  return next;
};

export const updateChatComposerDraft = (
  scopeId: string,
  updater: DraftUpdater,
): void => {
  const previous = getChatComposerDraft(scopeId);
  const next = updater(previous);
  if (next === previous) return;
  drafts.set(scopeId, next);
  schedulePersist();
  for (const listener of listeners.get(scopeId) ?? []) listener();
};

/** Drop an unsent draft when a new conversation is created in this scope. */
export const clearChatComposerDraft = (scopeId: string): void => {
  updateChatComposerDraft(scopeId, () => emptyDraft());
};

export const subscribeChatComposerDraft = (
  scopeId: string,
  listener: () => void,
): (() => void) => {
  const scopeListeners = listeners.get(scopeId) ?? new Set<() => void>();
  scopeListeners.add(listener);
  listeners.set(scopeId, scopeListeners);
  return () => {
    scopeListeners.delete(listener);
    if (scopeListeners.size === 0) listeners.delete(scopeId);
  };
};

/** Test-only reset; drafts intentionally live across renderer surface mounts. */
export const resetChatComposerDraftsForTests = (): void => {
  if (persistTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(persistTimer);
    persistTimer = null;
  }
  drafts.clear();
  listeners.clear();
  hydratedFromStorage = false;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(STORAGE_KEY);
    }
  } catch {
    // Ignore test environments without storage.
  }
};
