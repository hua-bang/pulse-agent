// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { queryChatDrafts } from '../../../platform/web-host/mobile/chatDraftBridge';
import {
  getChatComposerDraft,
  listChatComposerDrafts,
  requestChatComposerDraftAdoption,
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

  it('moves an unassigned draft into the next new conversation, never the one being left', () => {
    write('ws-a', 'carry me');
    const leaving = subscribeChatComposerDraft('ws-a::old', () => {});
    expect(requestChatComposerDraftAdoption('ws-a')).toBe(true);
    // Re-subscribing the conversation the user is leaving must not take the draft.
    leaving();
    subscribeChatComposerDraft('ws-a::old', () => {});
    expect(getChatComposerDraft('ws-a::old').input).toBe('');
    subscribeChatComposerDraft('ws-b::new', () => {});
    expect(getChatComposerDraft('ws-b::new').input).toBe('');
    subscribeChatComposerDraft('ws-a::new', () => {});
    expect(getChatComposerDraft('ws-a::new').input).toBe('carry me');
    expect(getChatComposerDraft('ws-a').input).toBe('');
  });

  it('does not overwrite text already typed in the target conversation', () => {
    write('ws-a', 'unassigned');
    write('ws-a::typed', 'mine');
    requestChatComposerDraftAdoption('ws-a');
    subscribeChatComposerDraft('ws-a::typed', () => {});
    expect(getChatComposerDraft('ws-a::typed').input).toBe('mine');
    expect(getChatComposerDraft('ws-a').input).toBe('unassigned');
  });

  it('refuses adoption when the store has no unassigned draft', () => {
    expect(requestChatComposerDraftAdoption('ws-a')).toBe(false);
  });
});
