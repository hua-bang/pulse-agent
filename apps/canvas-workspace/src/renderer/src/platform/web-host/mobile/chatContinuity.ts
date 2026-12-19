import { H5_CHAT_HEADER_CHANGE } from '../types';
import {
  H5_DRAFT_RESUME_EVENT,
  H5_DRAFT_RETAINED_EVENT,
  type H5DraftResume,
  type H5DraftRetained,
} from './chatDraftBridge';
import { showH5ActionToast } from './h5SafeDelete';
import { h5Copy } from './h5Copy';
import type { PageSession } from './taskReturn';

const TOAST_ID = 'pulse-h5-toast';
const SETTLE_TIMEOUT_MS = 5000;

/** Hide the floating toast before a drawer or sheet opens under it. */
export function hideH5Toast(): void {
  document.getElementById(TOAST_ID)?.classList.remove('is-visible');
}

const sessionKey = (storeId: string, sessionId: string) => JSON.stringify([storeId, sessionId]);

/**
 * Keeps H5 users oriented when they leave a conversation with unsent text:
 * names the conversation that kept the draft, offers a one-tap return, and
 * resumes a draft that was typed before its conversation had an ID.
 */
export function bindChatContinuity(openChat: (page?: PageSession) => void) {
  // The header shows the new conversation by the time the page reports the kept draft.
  const titles = new Map<string, string>();
  const rememberTitles = () => {
    for (const header of document.querySelectorAll<HTMLElement>('[data-chat-surface][data-chat-store]')) {
      const { chatStore, chatSession, chatTitle } = header.dataset;
      if (chatStore && chatSession && chatTitle) titles.set(sessionKey(chatStore, chatSession), chatTitle);
    }
  };

  const onRetained = (event: Event) => {
    const detail = (event as CustomEvent<H5DraftRetained>).detail;
    const copy = h5Copy();
    if (!detail?.storeId || !detail.sessionId) return showH5ActionToast(copy.draftKept());
    const title = titles.get(sessionKey(detail.storeId, detail.sessionId));
    showH5ActionToast(copy.draftKept(title), {
      label: copy.back,
      onAction: () => openChat({ workspaceId: detail.storeId, sessionId: detail.sessionId }),
    });
  };

  let settle: (() => void) | undefined;
  const pageVisible = () => {
    const { dataset } = document.documentElement;
    return dataset.pulseH5Tab === 'chat' && dataset.pulseH5Global === 'true';
  };

  function attempt(storeId: string): Promise<boolean> {
    const detail: H5DraftResume = { storeId, accepted: false };
    window.dispatchEvent(new CustomEvent(H5_DRAFT_RESUME_EVENT, { detail }));
    return detail.accepted && detail.done ? detail.done.catch(() => false) : Promise.resolve(false);
  }

  /** Wait until the full-page chat reports a resolved conversation, or time out. */
  function pageSettled(): Promise<void> {
    settle?.();
    return new Promise(resolve => {
      const done = () => {
        window.clearTimeout(timer);
        window.removeEventListener('pulse-h5-session-resolved', done);
        if (settle === done) settle = undefined;
        resolve();
      };
      const timer = window.setTimeout(done, SETTLE_TIMEOUT_MS);
      settle = done;
      window.addEventListener('pulse-h5-session-resolved', done);
    });
  }

  async function resumeDraft(storeId: string): Promise<boolean> {
    if (pageVisible() && await attempt(storeId)) return true;
    const settled = pageSettled();
    openChat();
    await settled;
    if (await attempt(storeId)) return true;
    // The draft stays in the store, so the user can retry without retyping.
    const copy = h5Copy();
    showH5ActionToast(copy.draftResumeFailed, { label: copy.retry, onAction: () => void resumeDraft(storeId) });
    return false;
  }

  rememberTitles();
  window.addEventListener(H5_CHAT_HEADER_CHANGE, rememberTitles);
  window.addEventListener(H5_DRAFT_RETAINED_EVENT, onRetained);
  return {
    resumeDraft,
    destroy() {
      settle?.();
      window.removeEventListener(H5_CHAT_HEADER_CHANGE, rememberTitles);
      window.removeEventListener(H5_DRAFT_RETAINED_EVENT, onRetained);
    },
  };
}
