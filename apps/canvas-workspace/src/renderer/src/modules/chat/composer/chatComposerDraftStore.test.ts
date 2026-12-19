// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { queryChatDrafts } from '../../../platform/web-host/mobile/chatDraftBridge';
import {
  getChatComposerDraft,
  listChatComposerDrafts,
  moveUnassignedChatComposerDraft,
  resetChatComposerDraftsForTests,
  subscribeChatComposerDraft,
  updateChatComposerDraft,
} from './chatComposerDraftStore';

const write = (key: string, input: string) => updateChatComposerDraft(key, previous => ({ ...previous, input }));

describe('chatComposerDraftStore H5 continuity', () => {
  afterEach(() => resetChatComposerDraftsForTests());

  it('lists non-empty drafts, including unassigned ones, through the window bridge', () => {
    write('ws-a::s1', 'session draft');
    write('ws-a', '  unassigned\n draft ');
    write('ws-b::s2', '   ');
    const drafts = queryChatDrafts();
    expect(drafts).toEqual(listChatComposerDrafts());
    expect(drafts.map(({ storeId, sessionId, text }) => ({ storeId, sessionId, text }))).toEqual(expect.arrayContaining([
      { storeId: 'ws-a', sessionId: 's1', text: 'session draft' },
      { storeId: 'ws-a', sessionId: undefined, text: 'unassigned draft' },
    ]));
    expect(drafts).toHaveLength(2);
  });

  it('moves an unassigned draft into the named conversation, even one already open', () => {
    write('ws-a', 'carry me');
    // A reused empty conversation is already open when the draft moves.
    const listener = vi.fn();
    subscribeChatComposerDraft('ws-a::open', listener);
    expect(moveUnassignedChatComposerDraft('ws-a', 'open')).toBe(true);
    expect(getChatComposerDraft('ws-a::open').input).toBe('carry me');
    expect(getChatComposerDraft('ws-a').input).toBe('');
    expect(listener).toHaveBeenCalled();
    // Other conversations and stores never receive it.
    subscribeChatComposerDraft('ws-a::other', () => {});
    expect(getChatComposerDraft('ws-a::other').input).toBe('');
  });

  it('does not overwrite text already typed in the target conversation', () => {
    write('ws-a', 'unassigned');
    write('ws-a::typed', 'mine');
    expect(moveUnassignedChatComposerDraft('ws-a', 'typed')).toBe(false);
    expect(getChatComposerDraft('ws-a::typed').input).toBe('mine');
    expect(getChatComposerDraft('ws-a').input).toBe('unassigned');
  });

  it('refuses to move when the store has no unassigned draft', () => {
    expect(moveUnassignedChatComposerDraft('ws-a', 'next')).toBe(false);
  });
});
