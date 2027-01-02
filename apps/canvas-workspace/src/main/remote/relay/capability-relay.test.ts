import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedRemoteTarget } from '../client';
import {
  ALLOWED_REMOTE_RELAY_CAPABILITIES,
  startRemoteCapabilityRelay,
} from './capability-relay';

describe('remote desktop capability relay allowlist', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('includes the registered read-only browser, dock, and canvas capabilities by default', () => {
    expect(ALLOWED_REMOTE_RELAY_CAPABILITIES.has('browser.page.read')).toBe(true);
    expect(ALLOWED_REMOTE_RELAY_CAPABILITIES.has('browser.page.selection')).toBe(true);
    expect(ALLOWED_REMOTE_RELAY_CAPABILITIES.has('browser.tabs.list')).toBe(true);
    expect(ALLOWED_REMOTE_RELAY_CAPABILITIES.has('browser.plugin-pages.list')).toBe(true);
    expect(ALLOWED_REMOTE_RELAY_CAPABILITIES.has('canvas.nodes.read')).toBe(true);
    expect(ALLOWED_REMOTE_RELAY_CAPABILITIES.has('canvas.nodes.search')).toBe(true);
    expect(ALLOWED_REMOTE_RELAY_CAPABILITIES.has('host.renderer.eval')).toBe(false);
    expect(ALLOWED_REMOTE_RELAY_CAPABILITIES.has('plugins.install')).toBe(false);
  });

  it('honors extraAllowedCapabilities while always blocking host.renderer.eval and plugins.install', async () => {
    const encoder = new TextEncoder();
    const responses: Array<{ id: string; ok: boolean; value?: unknown; error?: { code: string } }> = [];

    const sseBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `event: capability_call\ndata: ${JSON.stringify({
              id: 'req-allowed',
              workspaceId: 'ws-remote',
              name: 'browser.tabs.open',
              input: { url: 'https://example.com' },
            })}\n\n`,
          ),
        );
        controller.enqueue(
          encoder.encode(
            `event: capability_call\ndata: ${JSON.stringify({
              id: 'req-blocked',
              workspaceId: 'ws-remote',
              name: 'host.renderer.eval',
              input: { code: '1+1' },
            })}\n\n`,
          ),
        );
        controller.close();
      },
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const targetUrl = String(url);
      if (targetUrl.includes('/v1/runtime/relay/events')) {
        return new Response(sseBody, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      if (targetUrl.includes('/v1/runtime/relay/respond')) {
        responses.push(JSON.parse(String(init?.body ?? '{}')));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });

    const target: ResolvedRemoteTarget = {
      workspaceId: 'ws-local',
      remoteWorkspaceId: 'ws-remote',
      endpoint: 'http://127.0.0.1:4770',
      token: 'tok',
    };

    const stop = startRemoteCapabilityRelay(target, {
      reconnectDelayMs: 60_000,
      extraAllowedCapabilities: ['browser.tabs.open', 'host.renderer.eval', 'plugins.install'],
      resolveExecutor: () => ({
        list: () => [],
        call: async (name) => ({ ok: true, value: { invoked: name } }),
      }),
    });

    await new Promise((r) => setTimeout(r, 30));
    stop();

    expect(responses.find((r) => r.id === 'req-allowed')).toMatchObject({
      id: 'req-allowed',
      ok: true,
      value: { invoked: 'browser.tabs.open' },
    });
    expect(responses.find((r) => r.id === 'req-blocked')).toMatchObject({
      id: 'req-blocked',
      ok: false,
      error: { code: 'capability_forbidden' },
    });
  });

  it('supports wildcard local-host target with REMOTE_BROWSER_CONTROL_CAPABILITIES and Global Chat active dock routing', async () => {
    const { REMOTE_BROWSER_CONTROL_CAPABILITIES } = await import('./capability-relay');
    const encoder = new TextEncoder();
    const responses: Array<{ id: string; ok: boolean; value?: unknown; error?: { code: string } }> = [];
    const calls: Array<{ name: string; workspaceId: string }> = [];

    const sseBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `event: capability_call\ndata: ${JSON.stringify({
              id: 'req-ws',
              workspaceId: 'ws-any',
              name: 'browser.page.press',
              input: { nodeId: 'link:1', key: 'Enter' },
            })}\n\n`,
          ),
        );
        controller.enqueue(
          encoder.encode(
            `event: capability_call\ndata: ${JSON.stringify({
              id: 'req-global',
              workspaceId: '__global_chat__',
              name: 'browser.tabs.open',
              input: { url: 'https://example.com' },
            })}\n\n`,
          ),
        );
        controller.enqueue(
          encoder.encode(
            `event: capability_call\ndata: ${JSON.stringify({
              id: 'req-unsafe',
              workspaceId: 'ws-any',
              name: 'browser.page.eval',
              input: { nodeId: 'link:1', code: 'return 1' },
            })}\n\n`,
          ),
        );
        controller.close();
      },
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const targetUrl = String(url);
      if (targetUrl.includes('/v1/runtime/relay/events')) {
        return new Response(sseBody, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      if (targetUrl.includes('/v1/runtime/relay/respond')) {
        responses.push(JSON.parse(String(init?.body ?? '{}')));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });

    const target: ResolvedRemoteTarget = {
      workspaceId: '*',
      remoteWorkspaceId: '*',
      endpoint: 'http://127.0.0.1:4770',
      token: 'tok',
    };

    const stop = startRemoteCapabilityRelay(target, {
      reconnectDelayMs: 60_000,
      extraAllowedCapabilities: REMOTE_BROWSER_CONTROL_CAPABILITIES,
      resolveExecutor: () => ({
        list: () => [],
        getActiveDockWorkspaceId: () => 'ws-visible',
        call: async (name, _input, workspaceId) => {
          calls.push({ name, workspaceId });
          return { ok: true, value: { invoked: name, workspaceId } };
        },
      }),
    });

    await new Promise((r) => setTimeout(r, 30));
    stop();

    expect(calls).toEqual([
      { name: 'browser.page.press', workspaceId: 'ws-any' },
      { name: 'browser.tabs.open', workspaceId: 'ws-visible' },
    ]);
    expect(responses.find((r) => r.id === 'req-ws')).toMatchObject({ ok: true });
    expect(responses.find((r) => r.id === 'req-global')).toMatchObject({ ok: true });
    expect(responses.find((r) => r.id === 'req-unsafe')).toMatchObject({
      ok: false,
      error: { code: 'capability_forbidden' },
    });
  });

  it('aborts a silent half-open SSE stream after idleTimeoutMs and reconnects', async () => {
    let connectCount = 0;
    let firstAborted = false;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const targetUrl = String(url);
      if (!targetUrl.includes('/v1/runtime/relay/events')) {
        return new Response('not found', { status: 404 });
      }
      connectCount += 1;
      const attempt = connectCount;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener(
            'abort',
            () => {
              if (attempt === 1) firstAborted = true;
              controller.error(new DOMException('Aborted', 'AbortError'));
            },
            { once: true },
          );
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });

    const target: ResolvedRemoteTarget = {
      workspaceId: 'ws-local',
      remoteWorkspaceId: 'ws-remote',
      endpoint: 'http://127.0.0.1:4770',
      token: 'tok',
    };

    const stop = startRemoteCapabilityRelay(target, {
      idleTimeoutMs: 40,
      reconnectDelayMs: 20,
      resolveExecutor: () => ({ list: () => [], call: async () => ({ ok: true, value: null }) }),
    });

    await new Promise((r) => setTimeout(r, 150));
    stop();

    expect(firstAborted).toBe(true);
    expect(connectCount).toBeGreaterThanOrEqual(2);
  });
});
