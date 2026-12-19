// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanvasNode } from '../../../../../shared/canvas';
import { openCanvasNodeSheet } from '../mobileDrawer';
import { installMobileTouchBridge } from '../touchBridge';
import { bindCanvasNodeClick } from './canvasNodeClick';

vi.mock('../mobileDrawer', () => ({ openCanvasNodeSheet: vi.fn() }));

function touch(target: Element, type: string, x = 20, count = 1) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  const points = Array.from({ length: count }, (_, identifier) => ({
    identifier,
    clientX: x + identifier * 20,
    clientY: 20,
  }));
  Object.assign(event, {
    touches: type === 'touchend' || type === 'touchcancel' ? [] : points,
    changedTouches: points,
  });
  target.dispatchEvent(event);
  return event;
}

describe('H5 canvas node taps', () => {
  let body: HTMLElement;
  let unbind: () => void;
  let uninstall: () => void;
  const note = { id: 'note', title: '', type: 'text' } as CanvasNode;
  const ask = vi.fn();
  let workspace: string;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('innerWidth', 390);
    workspace = 'first';
    document.body.innerHTML = `
      <div class="canvas-container">
        <div class="canvas-node canvas-node--frame" data-node-id="frame">
          <div class="canvas-node" data-node-id="note">
            <div class="text-node-body"><p>Untitled</p></div>
          </div>
        </div>
      </div>`;
    body = document.querySelector('.text-node-body')!;
    uninstall = installMobileTouchBridge();
    unbind = bindCanvasNodeClick({
      isCanvasTab: () => true,
      getActiveWorkspaceId: () => workspace,
      findNode: id => id === note.id ? note : undefined,
      canEdit: true,
      onAskAgent: ask,
      onOpenReader: vi.fn(),
      onDelete: vi.fn(),
    });
  });

  afterEach(() => {
    unbind();
    uninstall();
    document.body.replaceChildren();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it.each([320, 390])('opens the child once at %i and checks workspace on action', width => {
    vi.stubGlobal('innerWidth', width);
    if (width === 320) {
      body.parentElement!.classList.add('canvas-node--mobile-lite');
      body.className = 'canvas-node-mobile-lite__snippet';
    }
    const text = body.querySelector('p')!;
    touch(text, 'touchstart');
    touch(text, 'touchmove', 23);
    expect(touch(text, 'touchend', 23).defaultPrevented).toBe(true);
    text.click();
    expect(openCanvasNodeSheet).toHaveBeenCalledOnce();
    const sheet = vi.mocked(openCanvasNodeSheet).mock.calls[0][0];
    expect(sheet.node).toBe(note);
    sheet.onAskAgent?.();
    expect(ask).toHaveBeenCalledWith('note');
    workspace = 'second';
    sheet.onAskAgent?.();
    expect(ask).toHaveBeenCalledOnce();
  });

  it.each(['drag', 'swipe', 'pinch', 'cancel', 'hold'])('rejects %s and accepts the next contact immediately', gesture => {
    touch(body, 'touchstart');
    if (gesture === 'drag' || gesture === 'hold') vi.advanceTimersByTime(330);
    if (gesture === 'pinch') touch(body, 'touchstart', 20, 2);
    if (gesture === 'drag' || gesture === 'swipe') touch(body, 'touchmove', 45);
    touch(body, gesture === 'cancel' ? 'touchcancel' : 'touchend');
    body.click();
    expect(openCanvasNodeSheet).not.toHaveBeenCalled();
    touch(body, 'touchstart');
    touch(body, 'touchend');
    expect(openCanvasNodeSheet).toHaveBeenCalledOnce();
  });

  it('lets a fresh add-to-chat tap through even when a drag emitted no click', () => {
    const button = document.createElement('button');
    button.className = 'node-add-to-chat';
    body.append(button);
    button.onclick = ask;
    touch(body, 'touchstart');
    vi.advanceTimersByTime(330);
    touch(body, 'touchmove', 50);
    touch(body, 'touchend', 50);
    touch(button, 'touchstart');
    touch(button, 'touchend');
    button.click();
    expect(ask).toHaveBeenCalledOnce();
    expect(openCanvasNodeSheet).not.toHaveBeenCalled();
  });

  it('ignores desktop clicks and releases capture when unbound', () => {
    vi.stubGlobal('innerWidth', 1280);
    body.click();
    vi.stubGlobal('innerWidth', 390);
    unbind();
    body.click();
    expect(openCanvasNodeSheet).not.toHaveBeenCalled();
  });

  it('leaves controls, links, editing and scroll gestures to the node', () => {
    body.innerHTML = `<a href="#note">Link</a><button>Ask</button><input>
      <span contenteditable="true"></span><span class="resize-handle"></span>
      <div class="file-preview--editable"></div><span role="button"></span>`;
    for (const control of Array.from(body.children)) {
      touch(control, 'touchstart');
      expect(touch(control, 'touchend').defaultPrevented).toBe(false);
      control.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    }
    body.className = 'node-body';
    body.style.overflowY = 'auto';
    Object.defineProperty(body, 'scrollHeight', { value: 900 });
    touch(body, 'touchstart');
    expect(touch(body, 'touchmove', 60).defaultPrevented).toBe(false);
    touch(body, 'touchend', 60);
    expect(openCanvasNodeSheet).not.toHaveBeenCalled();
  });
});
