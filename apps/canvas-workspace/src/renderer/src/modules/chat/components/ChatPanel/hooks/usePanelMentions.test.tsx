// @vitest-environment happy-dom
import { act, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { requestNodeMention } from '../../../../../platform/web-host/mobile/nodeMention';
import type { CanvasNode } from '../../../../../types';
import { serializeEditable } from '../../../mentions/serializeEditable';
import { useContextMentionInsertions } from '../../ChatComposer/useContextMentionInsertions';
import { useH5NodeAsk } from './usePanelMentions';

const nodes = [{ id: 'n', type: 'text', title: 'Checklist', data: {} } as CanvasNode];
const setInput = vi.fn();

function Panel({ workspaceId }: { workspaceId?: string }) {
  const editableRef = useRef<HTMLDivElement>(null);
  const { insertNodeMention } = useContextMentionInsertions({
    editableRef, nodes, workspaceId, setInput, describeTab: () => '',
  });
  useH5NodeAsk(workspaceId, nodes, editableRef, insertNodeMention);
  return (
    <div className="chat-input-container">
      <div
        contentEditable
        ref={editableRef}
        onInput={event => setInput(serializeEditable(event.currentTarget))}
      />
      <button type="button" className="chat-send-btn">Send</button>
    </div>
  );
}

it('delivers once to the ready workspace and serializes edits after reference removal', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('__PULSE_WEB_HOST__', true);
  vi.stubGlobal('innerWidth', 390);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  let cancel: (() => void) | undefined;
  try {
    act(() => root.render(<Panel />));
    const editor = host.querySelector<HTMLElement>('[contenteditable]')!;
    Object.defineProperty(editor, 'isContentEditable', { value: true });
    Object.defineProperty(editor, 'getClientRects', { value: () => [new DOMRect()] });
    editor.textContent = 'draft';
    cancel = requestNodeMention('a', 'n', vi.fn());
    expect(host.querySelector('.chat-send-btn')?.hasAttribute('inert')).toBe(true);
    act(() => root.render(<Panel workspaceId="a" />));
    expect(setInput).toHaveBeenCalledWith('draft @[node:n|Checklist] ');
    expect(host.querySelectorAll('[data-mention-kind="node"]')).toHaveLength(1);
    expect(host.querySelector('.pulse-h5-reference')?.textContent).toContain('已引用');
    editor.append('more');
    host.querySelector<HTMLButtonElement>('[aria-label="移除引用"]')!.click();
    expect(setInput.mock.lastCall?.[0].trim()).toMatch(/^draft +more$/);
    expect(host.querySelector('[data-mention-kind="node"]')).toBeNull();
  } finally {
    cancel?.();
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
