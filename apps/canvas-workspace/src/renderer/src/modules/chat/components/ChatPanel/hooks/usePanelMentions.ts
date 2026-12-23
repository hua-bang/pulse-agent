import { type RefObject, useEffect } from 'react';
import {
  H5_ASK_NODE_EVENT,
  H5_COMPOSER_READY_EVENT,
  H5_SEND_PROMPT_EVENT,
  type H5NodeRequest,
  type H5PromptRequest,
} from '../../../../../platform/web-host/types';
import type { CanvasNode } from '../../../../../types';
import type { ChatPanelProps } from '../types';

export function useMentionRegistration<Mention>(
  register: ((insert: Mention) => () => void) | undefined,
  insert: Mention,
  disabled: boolean,
) {
  useEffect(() => {
    if (!disabled) return register?.(insert);
  }, [disabled, insert, register]);
}

export function useH5PromptHandoff(
  conversationKey: string | undefined,
  sendMessage: (text: string) => void,
) {
  useEffect(() => {
    if (typeof __PULSE_WEB_HOST__ === 'undefined' || !__PULSE_WEB_HOST__) return;
    if (!conversationKey) return;
    const onPrompt = (event: Event) => {
      const request = (event as CustomEvent<H5PromptRequest>).detail;
      if (!request || request.accepted || !request.prompt.trim()) return;
      if (window.innerWidth > 768) return;
      if (!conversationKey.includes(request.sessionId)) return;
      request.accepted = true;
      sendMessage(request.prompt.trim());
    };
    window.addEventListener(H5_SEND_PROMPT_EVENT, onPrompt);
    window.dispatchEvent(new Event(H5_COMPOSER_READY_EVENT));
    return () => window.removeEventListener(H5_SEND_PROMPT_EVENT, onPrompt);
  }, [conversationKey, sendMessage]);
}

export function useH5NodeAsk(
  workspaceId: string | undefined,
  nodes: ChatPanelProps['nodes'],
  editableRef: RefObject<HTMLDivElement>,
  insertNode: (node: CanvasNode) => void,
) {
  useEffect(() => {
    if (typeof __PULSE_WEB_HOST__ === 'undefined' || !__PULSE_WEB_HOST__) return;
    let resize: ResizeObserver | undefined;
    const stopTracking = () => {
      resize?.disconnect();
      resize = undefined;
    };
    const onAsk = (event: Event) => {
      const request = (event as CustomEvent<H5NodeRequest>).detail;
      if (!workspaceId || window.innerWidth > 768 || request?.workspaceId !== workspaceId || request.accepted) return;
      const node = nodes?.find(item => item.id === request.nodeId);
      const editor = editableRef.current;
      if (!node || !editor?.isContentEditable || !editor.getClientRects().length) return;
      const chips = editor.querySelectorAll<HTMLElement>('[data-mention-kind="node"]');
      const existing = Array.from(chips).find(({ dataset }) =>
        dataset.nodeId === node.id && (!dataset.workspaceId || dataset.workspaceId === workspaceId));
      stopTracking();
      if (existing) {
        editor.focus();
        existing.scrollIntoView({ block: 'nearest' });
      } else {
        insertNode(node);
        editor.scrollTop = editor.scrollHeight;
        if (document.documentElement.dataset.pulseH5CanvasChat) {
          resize = new ResizeObserver(() => {
            if (document.activeElement !== editor || !document.documentElement.dataset.pulseH5CanvasChat) {
              return stopTracking();
            }
            editor.scrollTop = editor.scrollHeight;
          });
          resize.observe(editor);
        }
      }
      request.accepted = true;
    };
    window.addEventListener(H5_ASK_NODE_EVENT, onAsk);
    const editor = editableRef.current;
    const container = editor?.closest<HTMLElement>('.chat-input-container');
    if (container) container.dataset.h5MentionHost = workspaceId ?? '';
    const interactions = ['pointerdown', 'keydown', 'input', 'wheel', 'blur'];
    for (const type of interactions) editor?.addEventListener(type, stopTracking);
    window.dispatchEvent(new Event(H5_COMPOSER_READY_EVENT));
    return () => {
      stopTracking();
      if (container) delete container.dataset.h5MentionHost;
      for (const type of interactions) editor?.removeEventListener(type, stopTracking);
      window.removeEventListener(H5_ASK_NODE_EVENT, onAsk);
    };
  }, [workspaceId, nodes, editableRef, insertNode]);
}
