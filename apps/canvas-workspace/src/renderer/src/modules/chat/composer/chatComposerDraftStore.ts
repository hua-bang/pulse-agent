import type { ChatImageAttachment } from '../../../types';
import {
  H5_DRAFT_QUERY_EVENT,
  type H5DraftQuery,
  type H5DraftSummary,
} from '../../../platform/web-host/mobile/chatDraftBridge';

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

const SESSION_SEPARATOR = '::';

const drafts = new Map<string, ChatComposerDraft>();
const updatedAt = new Map<string, number>();
const listeners = new Map<string, Set<() => void>>();
let persistTimer: number | null = null;
let hydratedFromStorage = false;
let flushOnPageHide = false;

/** Draft key of one conversation, or of a store's draft that has no conversation yet. */
export const chatComposerDraftKey = (storeId: string, sessionId?: string): string =>
  sessionId ? `${storeId}${SESSION_SEPARATOR}${sessionId}` : storeId;

function parseDraftKey(key: string): { storeId: string; sessionId?: string } {
  const index = key.indexOf(SESSION_SEPARATOR);
  if (index < 0) return { storeId: key };
  return { storeId: key.slice(0, index), sessionId: key.slice(index + SESSION_SEPARATOR.length) };
}

const hasContent = (draft: ChatComposerDraft) => Boolean(draft.input.trim() || draft.attachments.length);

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
      updatedAt.set(key, Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0);
    }
  }
}

function flushPersistedDrafts(): void {
  if (persistTimer !== null && typeof window !== 'undefined') window.clearTimeout(persistTimer);
  persistTimer = null;
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    const entries: Array<[string, PersistedDraftEntry]> = [];
    for (const [key, draft] of drafts.entries()) {
      if (!draft.input.trim()) continue;
      if (draft.input.length > MAX_DRAFT_CHARS) continue;
      entries.push([
        key,
        {
          input: draft.input,
          html: draft.html.length <= MAX_DRAFT_CHARS * 2 ? draft.html : '',
          updatedAt: updatedAt.get(key) ?? 0,
        },
      ]);
    }
    // Keep the most recently edited drafts, not the first keys created.
    const trimmed = entries
      .sort(([, left], [, right]) => right.updatedAt - left.updatedAt)
      .slice(0, MAX_PERSISTED_DRAFTS);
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
  if (!flushOnPageHide) {
    // A reload or tab close inside the debounce window must not drop the last keystrokes.
    flushOnPageHide = true;
    window.addEventListener('pagehide', () => {
      if (persistTimer !== null) flushPersistedDrafts();
    });
  }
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
  updatedAt.set(scopeId, Date.now());
  schedulePersist();
  for (const listener of listeners.get(scopeId) ?? []) listener();
};

/** Non-empty drafts, newest first, including drafts that have no conversation yet. */
export const listChatComposerDrafts = (): H5DraftSummary[] => {
  hydrateOnce();
  const summaries: H5DraftSummary[] = [];
  for (const [key, draft] of drafts.entries()) {
    if (!hasContent(draft)) continue;
    summaries.push({
      ...parseDraftKey(key),
      text: draft.input.replace(/\s+/g, ' ').trim(),
      updatedAt: updatedAt.get(key) ?? 0,
    });
  }
  return summaries.sort((left, right) => right.updatedAt - left.updatedAt);
};

/**
 * Move a store's unassigned draft into one conversation of that store. The
 * caller names the conversation it created, so the draft cannot land in a
 * conversation that happened to open at the same time. Text already typed in
 * the target wins; the unassigned draft then stays where it is.
 */
export const moveUnassignedChatComposerDraft = (storeId: string, sessionId: string): boolean => {
  const source = getChatComposerDraft(storeId);
  if (!sessionId || !hasContent(source)) return false;
  const key = chatComposerDraftKey(storeId, sessionId);
  if (hasContent(getChatComposerDraft(key))) return false;
  updateChatComposerDraft(key, () => ({ ...source }));
  updateChatComposerDraft(storeId, () => emptyDraft());
  return true;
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
  updatedAt.clear();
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

// The H5 shell lists drafts through a window event because platform/ never imports modules/.
if (typeof window !== 'undefined') {
  window.addEventListener(H5_DRAFT_QUERY_EVENT, (event) => {
    (event as CustomEvent<H5DraftQuery>).detail.drafts = listChatComposerDrafts();
  });
}
