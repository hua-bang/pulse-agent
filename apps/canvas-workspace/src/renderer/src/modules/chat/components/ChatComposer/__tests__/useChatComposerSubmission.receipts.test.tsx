// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../../../i18n';
import { resetChatComposerDraftsForTests } from '../../../composer/chatComposerDraftStore';
import { useConversationRuntimeStream } from '../../../runtime/useConversationRuntimeStream';
import { useChatComposerInput } from '../useChatComposerInput';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
let composer: ReturnType<typeof useChatComposerInput>;
let resolveStart: (ok: boolean) => void;
const start = vi.fn(() => new Promise<boolean>(resolve => { resolveStart = resolve; }));
const queue = vi.fn(async () => true);

function Probe({ workspaceId, sessionId }: { workspaceId: string; sessionId: string }) {
  composer = useChatComposerInput({
    agentScope: { kind: 'workspace', workspaceId },
    sessionId,
    onSubmit: start,
    onSubmitDuringRun: queue,
  });
  // Intentionally reuse the editable across switches.
  return <div contentEditable ref={composer.editableRef} />;
}

function open(workspaceId = 'a', sessionId = 'one') {
  act(() => {
    root.render(<I18nProvider><Probe workspaceId={workspaceId} sessionId={sessionId} /></I18nProvider>);
  });
}

function type(text: string) {
  act(() => {
    composer.editableRef.current!.append(text);
    composer.handleInput();
  });
}

function send() {
  let receipt!: Promise<boolean>;
  act(() => { receipt = composer.submitCurrentInput(); });
  return receipt;
}

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  open();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resetChatComposerDraftsForTests();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it('separates immediate follow-ups and leaves the third draft intact after a late completion', async () => {
  type('开始检查');
  const receipt = send();
  expect(composer.input).toBe('');
  expect(host.textContent).toBe('');
  for (const text of ['补充甲', '补充乙']) {
    type(text);
    await act(async () => { await composer.submitCurrentInputDuringRun('follow-up'); });
  }
  type('第三条草稿');
  await act(async () => { resolveStart(true); await receipt; });
  expect(start).toHaveBeenCalledWith('开始检查', undefined, []);
  expect(queue.mock.calls).toEqual([
    ['follow-up', '补充甲', undefined],
    ['follow-up', '补充乙', undefined],
  ]);
  expect(composer.input).toBe('第三条草稿');
  expect(host.textContent).toBe('第三条草稿');
});

it.each([true, false])('isolates a late receipt across workspace and session switches (%s)', async accepted => {
  type('original');
  const receipt = send();
  open('a', 'two');
  type('other session');
  open('b', 'one');
  type('other workspace');
  await act(async () => { resolveStart(accepted); await receipt; });
  expect(host.textContent).toBe('other workspace');
  open('a', 'two');
  expect(host.textContent).toBe('other session');
  open();
  expect(host.textContent).toBe(accepted ? '' : 'original');
});

it('never restores over a newer draft, even when that draft was typed and erased', async () => {
  type('original');
  const receipt = send();
  type('newer');
  act(() => composer.replaceInput(''));
  await act(async () => { resolveStart(false); await receipt; });
  expect(composer.input).toBe('');
  expect(host.textContent).toBe('');
});

it('restores rich text after immediate refusal without losing the original chip', async () => {
  start.mockResolvedValueOnce(false);
  act(() => {
    composer.editableRef.current!.innerHTML = 'ask <span data-mention="node:n|Plan">Plan</span>';
    composer.handleInput();
  });
  await act(async () => { await composer.submitCurrentInput(); });
  expect(composer.input).toBe('ask @[node:n|Plan]');
  expect(host.querySelector('[data-mention]')?.textContent).toBe('Plan');
});

it('leaves a newer draft intact on a late refusal and rejects a stale submit handler', async () => {
  type('开始检查');
  const stale = composer.submitCurrentInput;
  const receipt = send();
  type('第三条草稿');
  await act(async () => {
    expect(await stale()).toBe(false);
    resolveStart(false);
    await receipt;
  });
  expect(start).toHaveBeenCalledOnce();
  expect(host.textContent).toBe('第三条草稿');
  expect(composer.input).toBe('第三条草稿');
});

it('does not clear the next conversation when a queued submission resolves late', async () => {
  let resolveQueue!: (ok: boolean) => void;
  queue.mockImplementationOnce(() => new Promise<boolean>(resolve => { resolveQueue = resolve; }));
  type('补充甲');
  let receipt!: Promise<boolean>;
  act(() => { receipt = composer.submitCurrentInputDuringRun('follow-up'); });
  open('a', 'two');
  type('新会话草稿');
  await act(async () => { resolveQueue(true); await receipt; });
  expect(composer.input).toBe('新会话草稿');
  expect(host.textContent).toBe('新会话草稿');
});

it('keeps the first POST out of the real queue when Stop and completion precede its receipt', async () => {
  const agentScope = { kind: 'workspace', workspaceId: 'ws-review' } as const;
  const key = { storeId: agentScope.workspaceId, sessionId: 'review-session' };
  let stream!: ReturnType<typeof useConversationRuntimeStream>;
  let complete!: (result: { ok: boolean; stopped: boolean; response: string }) => void;
  let accept!: () => void;
  const conversationChat = vi.fn(() => new Promise<{ ok: boolean }>(resolve => {
    accept = () => resolve({ ok: true });
  }));
  const conversationAbort = vi.fn(async () => ({ ok: true }));
  const listen = () => () => undefined;
  vi.stubGlobal('canvasWorkspace', {
    agent: {
      conversationChat, conversationAbort,
      onTextDelta: listen, onToolCall: listen, onToolResult: listen, onToolInputStart: listen,
      onToolInputDelta: listen, onToolInputEnd: listen, onCompaction: listen, onClarifyRequest: listen,
      onRoleTurnStart: listen, onRoleTurnEnd: listen,
      onChatComplete: (sessionId: string, callback: typeof complete) => {
        expect(sessionId).toBe(key.sessionId);
        complete = callback;
        return () => undefined;
      },
    },
  });

  function RuntimeProbe() {
    stream = useConversationRuntimeStream({ agentScope, conversationKey: key });
    composer = useChatComposerInput({
      agentScope,
      sessionId: key.sessionId,
      onSubmit: stream.sendMessage,
      onSubmitDuringRun: stream.submitRunInput,
    });
    return <div contentEditable ref={composer.editableRef} onInput={composer.handleInput} />;
  }

  act(() => root.render(<I18nProvider><RuntimeProbe /></I18nProvider>));
  const insert = (text: string) => act(() => {
    const editor = composer.editableRef.current!;
    editor.append(text);
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  });
  insert('开始检查');
  const receipt = send();
  expect(stream.loading).toBe(true);
  for (const text of ['补充甲', '补充乙']) {
    insert(text);
    await act(async () => { await composer.submitCurrentInputDuringRun('follow-up'); });
  }
  expect(stream.runQueue.queuedInputs.map(row => row.text)).toEqual(['补充甲', '补充乙']);
  insert('第三条草稿');
  await act(async () => { await stream.runQueue.stopOrCheck(); });
  expect(conversationAbort).toHaveBeenCalledWith(agentScope, key.sessionId);
  act(() => complete({ ok: true, stopped: true, response: 'done' }));
  await act(async () => { accept(); await receipt; });

  expect(conversationChat).toHaveBeenCalledOnce();
  expect(stream.messages.filter(message => message.role === 'user').map(message => message.content))
    .toEqual(['开始检查']);
  expect(stream.runQueue.queuedInputs.map(row => [row.text, row.status]))
    .toEqual([['补充甲', 'held'], ['补充乙', 'held']]);
  expect(composer.input).toBe('第三条草稿');
  expect(host.textContent).toBe('第三条草稿');
  act(() => {
    for (const item of stream.runQueue.queuedInputs) stream.runQueue.removeQueuedInput(item.id);
  });
});
