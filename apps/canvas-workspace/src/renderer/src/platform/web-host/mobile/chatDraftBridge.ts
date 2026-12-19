/**
 * Window-event contract between the shared chat composer draft store
 * (modules/chat) and the H5 shell (platform/web-host). The platform layer
 * never imports modules/, so both sides depend only on this file.
 */

/** A non-empty composer draft. `sessionId` is absent for a draft that has no conversation yet. */
export interface H5DraftSummary {
  storeId: string;
  sessionId?: string;
  text: string;
  updatedAt: number;
}

/** Synchronous query: the draft store fills `drafts` while the event dispatches. */
export const H5_DRAFT_QUERY_EVENT = 'pulse-h5-draft-query';
export interface H5DraftQuery {
  drafts?: H5DraftSummary[];
}

/** The page kept a draft in its previous conversation while it opened a new one. */
export const H5_DRAFT_RETAINED_EVENT = 'pulse-h5-draft-retained';
export interface H5DraftRetained {
  storeId: string;
  sessionId: string;
}

/** Announce a kept draft only from the H5 full-page Chat tab; desktop has its own rail. */
export function announceH5DraftRetained(storeId: string, sessionId: string): void {
  const root = document.documentElement;
  const web = typeof __PULSE_WEB_HOST__ === 'undefined' || __PULSE_WEB_HOST__;
  const h5 = web && root.dataset.pulseWeb === 'true';
  if (!h5 || window.innerWidth > 768 || root.dataset.pulseH5Tab !== 'chat') return;
  const detail: H5DraftRetained = { storeId, sessionId };
  window.dispatchEvent(new CustomEvent(H5_DRAFT_RETAINED_EVENT, { detail }));
}

/**
 * Ask the visible full-page chat to start a new conversation in `storeId` and
 * move that store's unassigned draft into it. The page sets `accepted` and
 * `done` while the event dispatches.
 */
export const H5_DRAFT_RESUME_EVENT = 'pulse-h5-draft-resume';
export interface H5DraftResume {
  storeId: string;
  accepted: boolean;
  done?: Promise<boolean>;
}

/** Read the current drafts. Returns an empty list when no draft store is loaded. */
export function queryChatDrafts(): H5DraftSummary[] {
  const detail: H5DraftQuery = {};
  window.dispatchEvent(new CustomEvent(H5_DRAFT_QUERY_EVENT, { detail }));
  return detail.drafts ?? [];
}
