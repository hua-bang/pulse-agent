// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { H5_ASK_NODE_EVENT, H5_COMPOSER_READY_EVENT, type H5NodeRequest } from '../types';
import { requestNodeMention } from './nodeMention';
import { createTaskReturn } from './taskReturn';

let cancel: () => void;
const get = (selector: string) => document.querySelector<HTMLElement>(selector)!;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('innerWidth', 390);
  document.body.innerHTML = `
    <div class="pulse-h5-shell">
      <div data-h5-chat-topbar><span data-h5-chat-title>发布计划</span></div>
      <div class="pulse-h5-tabbar"></div>
      <div data-h5-reader-body></div>
      <div class="pulse-h5-card-scroll"></div>
      <div data-h5-node="n"><span class="pulse-h5-card-title">发布检查清单</span></div>
    </div>
    <div class="chat-panel">
      <div data-chat-surface="dock" data-chat-store="a" data-chat-title="发布计划" data-chat-workspace="项目 A"></div>
      <div data-h5-mention-host="a">
        <div contenteditable="true">保留这段正文</div>
        <button class="chat-send-btn"></button>
        <button class="chat-send-btn chat-send-btn--stop"></button>
      </div>
    </div>`;
});

afterEach(() => {
  cancel?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.pulseH5CanvasChat;
  document.body.replaceChildren();
});

describe('H5 workspace mentions', () => {
  it.each(['full', 'half'])('blocks send and queue until retry succeeds in %s view', mode => {
    if (mode === 'half') document.documentElement.dataset.pulseH5CanvasChat = mode;
    const editor = get('[contenteditable]');
    const send = get('.chat-send-btn');
    const stop = get('.chat-send-btn--stop');
    const submit = vi.fn();
    const stopped = vi.fn();
    send.onclick = submit;
    stop.onclick = stopped;
    cancel = requestNodeMention('a', 'n', vi.fn());
    expect(get('.pulse-h5-reference strong').textContent).toBe('发布检查清单');
    expect(get('.pulse-h5-reference small').textContent).toBe('项目 A · 发布计划');
    expect(get('.pulse-h5-reference span').textContent).toContain('正在引用');
    expect(send.hasAttribute('inert')).toBe(true);
    send.click();
    stop.click();
    expect(stopped).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(4000);
    expect(get('.pulse-h5-reference').textContent).toContain('引用失败');
    send.click();
    expect(submit).not.toHaveBeenCalled();
    expect(editor.textContent).toBe('保留这段正文');
    const accept = vi.fn((event: Event) => {
      const request = (event as CustomEvent<H5NodeRequest>).detail;
      expect(request).toMatchObject({ workspaceId: 'a', nodeId: 'n' });
      editor.insertAdjacentHTML('beforeend', '<span contenteditable="false" data-mention-kind="node" data-node-id="n">卡片</span>');
      request.accepted = true;
    });
    window.addEventListener(H5_ASK_NODE_EVENT, accept, { once: true });
    get('.pulse-h5-reference button').click();
    window.dispatchEvent(new Event(H5_COMPOSER_READY_EVENT));
    expect(accept).toHaveBeenCalledOnce();
    expect(get('.pulse-h5-reference').textContent).toContain('已引用');
    expect(send.hasAttribute('inert')).toBe(false);
    send.click();
    expect(submit).toHaveBeenCalledOnce();
    const input = vi.fn();
    editor.addEventListener('input', input);
    get('[aria-label="移除引用"]').click();
    expect(input).toHaveBeenCalledOnce();
    expect(editor.textContent).toBe('保留这段正文');
  });

  it('ignores a late composer after removal and preserves an unrelated same-id chip', () => {
    const editor = get('[contenteditable]');
    editor.insertAdjacentHTML('beforeend', '<span data-mention-kind="node" data-node-id="n" data-workspace-id="b">B</span>');
    cancel = requestNodeMention('a', 'n', vi.fn());
    const late = vi.fn();
    window.addEventListener(H5_ASK_NODE_EVENT, late);
    try {
      get('[aria-label="移除引用"]').click();
      window.dispatchEvent(new Event(H5_COMPOSER_READY_EVENT));
      vi.advanceTimersByTime(4000);
      expect(late).not.toHaveBeenCalled();
      expect(editor.textContent).toBe('保留这段正文B');
      expect(document.querySelector('.pulse-h5-reference')).toBeNull();
    } finally {
      window.removeEventListener(H5_ASK_NODE_EVENT, late);
    }
  });

  it('rechecks a missing chip when the dock remounts after a task', () => {
    const journey = createTaskReturn(get('.pulse-h5-shell'),
      () => ({ tab: 'chat', scope: 'workspace', project: 'A' }), () => cancel(), vi.fn());
    const editor = get('[contenteditable]');
    window.addEventListener(H5_ASK_NODE_EVENT, event => {
      editor.insertAdjacentHTML('beforeend', '<span data-mention-kind="node" data-node-id="n">卡片</span>');
      (event as CustomEvent<H5NodeRequest>).detail.accepted = true;
    }, { once: true });
    cancel = requestNodeMention('a', 'n', vi.fn());
    expect(get('.pulse-h5-reference').dataset.state).toBe('ready');
    expect(get('.pulse-h5-reference strong').hidden).toBe(true);
    journey.begin({ workspaceId: 'b', sessionId: 's', title: 'B' });
    cancel();
    editor.textContent = '保留这段正文';
    get('.pulse-h5-return').click();
    expect(get('.pulse-h5-reference').dataset.state).toBe('loading');
    expect(get('.chat-send-btn').hasAttribute('inert')).toBe(true);
    vi.advanceTimersByTime(4000);
    expect(get('.pulse-h5-reference').dataset.state).toBe('failed');
    expect(editor.textContent).toBe('保留这段正文');
    journey.destroy();
  });

  it('keeps a failed draft blocked after a task round trip until explicit removal', () => {
    const host = get('.pulse-h5-shell');
    const journey = createTaskReturn(host, () => ({ tab: 'chat', scope: 'workspace', project: 'A' }),
      () => cancel(), vi.fn());
    const submit = vi.fn();
    get('.chat-send-btn').onclick = submit;
    cancel = requestNodeMention('a', 'n', vi.fn());
    vi.advanceTimersByTime(4000);
    journey.begin({ workspaceId: 'b', sessionId: 's', title: 'B' });
    cancel();
    expect(host.querySelector('.pulse-h5-return')?.textContent).toContain('发布计划');
    expect(document.querySelector('.pulse-h5-reference')).toBeNull();
    get('.pulse-h5-return').click();
    get('.chat-send-btn').click();
    expect(submit).not.toHaveBeenCalled();
    get('[aria-label="移除引用"]').click();
    window.dispatchEvent(new Event(H5_COMPOSER_READY_EVENT));
    get('.chat-send-btn').click();
    expect(submit).toHaveBeenCalledOnce();
    expect(get('[contenteditable]').textContent).toBe('保留这段正文');
    journey.destroy();
  });
});

it('keeps English recovery actions separate from sending', () => {
  const language = document.documentElement.lang;
  document.documentElement.lang = 'en-US';
  const send = vi.fn();
  get('.chat-send-btn').onclick = send;
  try {
    cancel = requestNodeMention('a', 'n', vi.fn());
    vi.advanceTimersByTime(4100);
    expect(get('.pulse-h5-reference span').textContent).toBe('Card not added');
    expect(get('.pulse-h5-reference button').textContent).toBe('Retry');
    get('[aria-label="Remove reference"]').click();
    expect(get('[contenteditable]').textContent).toBe('保留这段正文');
    expect(send).not.toHaveBeenCalled();
  } finally {
    document.documentElement.lang = language;
  }
});
