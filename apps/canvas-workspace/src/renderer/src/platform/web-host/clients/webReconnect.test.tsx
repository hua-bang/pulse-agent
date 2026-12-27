// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useH5PromptHandoff } from '../../../modules/chat/components/ChatPanel/hooks/usePanelMentions';
import {
  mountRemoteConnectionBanner,
  reportRemoteConnectionState,
} from '../mobile/remoteConnectionState';
import {
  H5_COMPOSER_READY_EVENT,
  H5_SEND_PROMPT_EVENT,
  type H5PromptRequest,
} from '../types';
import { runChatRoomSseStream } from './webChatRoomSse';
import { createWebPtySessionRegistry } from './webPtySessionRegistry';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('H5 wake reconnect and prompt handoff regressions', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    reportRemoteConnectionState('chat-room-sse', 'connected');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('flushes queued PTY reconnect timers immediately on wake and resets attempt count', () => {
    const registry = createWebPtySessionRegistry(() => undefined);
    const states: Array<{ status: string; attempt?: number }> = [];
    registry.onState('pty-1', (state) => states.push(state));

    let runs = 0;
    registry.scheduleReconnect('pty-1', () => {
      runs += 1;
    });
    expect(runs).toBe(0);
    expect(states.at(-1)).toEqual({ status: 'reconnecting', attempt: 1 });

    registry.flushReconnects();
    expect(runs).toBe(1);

    // Next scheduled reconnect restarts from attempt 1 after flush reset.
    registry.scheduleReconnect('pty-1', () => {
      runs += 1;
    });
    expect(states.at(-1)).toEqual({ status: 'reconnecting', attempt: 1 });
    registry.clearReconnect('pty-1');
  });

  it('wakes runChatRoomSseStream from retry backoff on online event and reports auth-expired on 401', async () => {
    let callCount = 0;
    const payloads: Array<Record<string, unknown>> = [];
    const abort = new AbortController();

    globalThis.fetch = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) {
        return new Response('Bad Gateway', { status: 502 });
      }
      if (callCount === 2) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"kind":"turn_done"}\n\n'));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return new Response('Unauthorized', { status: 401 });
    }) as unknown as typeof fetch;

    const unmountBanner = mountRemoteConnectionBanner();

    const donePromise = runChatRoomSseStream({
      endpoint: 'https://vps.example.test',
      authHeader: { Authorization: 'Bearer tok' },
      workspaceId: 'ws-1',
      abort,
      onPayload: (payload) => payloads.push(payload),
      onCleanup: () => undefined,
    });

    await vi.waitFor(() => {
      expect(callCount).toBe(1);
    });
    // Wake immediately instead of waiting 3s backoff.
    window.dispatchEvent(new Event('online'));

    await donePromise;
    const banner = document.getElementById('pulse-remote-connection-banner');
    expect(banner?.dataset.status).toBe('auth-expired');
    unmountBanner();

    expect(callCount).toBe(3);
    expect(payloads).toEqual([{ kind: 'turn_done' }]);
  });

  it('delivers H5_SEND_PROMPT_EVENT to full-page ChatPageBody via useH5PromptHandoff', () => {
    vi.stubGlobal('__PULSE_WEB_HOST__', true);
    vi.stubGlobal('innerWidth', 390);
    const sendMessage = vi.fn();
    let readyCount = 0;
    const onReady = () => {
      readyCount += 1;
    };
    window.addEventListener(H5_COMPOSER_READY_EVENT, onReady);

    const Probe = () => {
      useH5PromptHandoff('global::sess-inbox-1', sendMessage);
      return null;
    };
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() => {
      root.render(<Probe />);
    });

    expect(readyCount).toBe(1);
    const detail: H5PromptRequest = {
      workspaceId: 'ws-1',
      sessionId: 'sess-inbox-1',
      prompt: '  Summarize active tasks  ',
      accepted: false,
    };
    window.dispatchEvent(new CustomEvent(H5_SEND_PROMPT_EVENT, { detail }));

    expect(detail.accepted).toBe(true);
    expect(sendMessage).toHaveBeenCalledWith('Summarize active tasks');

    act(() => {
      root.unmount();
    });
    host.remove();
    window.removeEventListener(H5_COMPOSER_READY_EVENT, onReady);
  });
});
