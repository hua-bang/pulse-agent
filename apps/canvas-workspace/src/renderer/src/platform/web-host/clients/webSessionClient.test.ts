import { describe, expect, it, vi } from 'vitest';
import type { PulseStorage } from '@pulse-coder/storage';

const { mockOpenRemoteStorage, mockReadSavedWebWorkspaces } = vi.hoisted(() => ({
  mockOpenRemoteStorage: vi.fn(),
  mockReadSavedWebWorkspaces: vi.fn(() => [] as Array<{
    workspaceId: string;
    workspaceName?: string;
    endpoint: string;
    token: string;
    role: 'admin' | 'collaborator' | 'editor' | 'viewer';
  }>),
}));
vi.mock('@pulse-coder/storage/remote', () => ({
  openRemoteStorage: mockOpenRemoteStorage,
}));
vi.mock('../authGate', () => ({
  readSavedWebWorkspaces: mockReadSavedWebWorkspaces,
}));

import { createWebSessionClient } from './webSessionClient';

function makeMockStorage() {
  const scopes = new Map<string, { revision: number; currentSessionId: string | null }>([
    ['ws-1', { revision: 2, currentSessionId: 'vps-new' }],
    ['ws-2', { revision: 1, currentSessionId: 'vps-other' }],
  ]);
  const conversations = new Map<
    string,
    Array<{ sessionId: string; metadata: Record<string, unknown>; messages: unknown[] }>
  >([
    [
      'ws-1',
      [
        {
          sessionId: 'vps-old',
          metadata: { title: 'Earlier chat', updatedAt: 1000, messageCount: 4, preview: 'hi' },
          messages: [
            { role: 'user', content: 'hello', timestamp: 900 },
            { role: 'assistant', content: 'hi', timestamp: 1000 },
          ],
        },
        {
          sessionId: 'vps-new',
          metadata: { title: 'New chat', updatedAt: 2000, messageCount: 2, preview: 'hey' },
          messages: [
            { role: 'user', content: 'new', timestamp: 1900 },
            { role: 'assistant', content: 'hey', timestamp: 2000 },
          ],
        },
        {
          sessionId: 'vps-empty',
          metadata: { title: 'Empty', updatedAt: 3000, messageCount: 0 },
          messages: [],
        },
      ],
    ],
    [
      'ws-2',
      [
        {
          sessionId: 'vps-other',
          metadata: { title: 'Other ws', updatedAt: 1500, messageCount: 2, preview: 'yo' },
          messages: [],
        },
      ],
    ],
  ]);

  const commitScope = vi.fn(async (input: { scopeId: string; currentSessionId?: string | null }) => {
    const prev = scopes.get(input.scopeId);
    scopes.set(input.scopeId, {
      revision: (prev?.revision ?? 0) + 1,
      currentSessionId: input.currentSessionId ?? null,
    });
    return { revision: (prev?.revision ?? 0) + 1 };
  });

  const commitConversation = vi.fn(
    async (input: {
      scopeId: string;
      sessionId: string;
      metadata?: Record<string, unknown>;
      replaceMessages?: unknown[];
    }) => {
      const list = conversations.get(input.scopeId) ?? [];
      const existingIdx = list.findIndex((item) => item.sessionId === input.sessionId);
      const nextEntry = {
        sessionId: input.sessionId,
        revision: (existingIdx >= 0 ? ((list[existingIdx] as { revision?: number }).revision ?? 1) : 0) + 1,
        metadata: input.metadata ?? (existingIdx >= 0 ? list[existingIdx].metadata : {}),
        messages: input.replaceMessages ?? (existingIdx >= 0 ? list[existingIdx].messages : []),
      };
      if (existingIdx >= 0) list[existingIdx] = nextEntry;
      else list.push(nextEntry);
      conversations.set(input.scopeId, list);
      return { revision: nextEntry.revision };
    },
  );

  const removeConversation = vi.fn(async (scopeId: string, sessionId: string) => {
    const list = conversations.get(scopeId) ?? [];
    conversations.set(
      scopeId,
      list.filter((item) => item.sessionId !== sessionId),
    );
    return { revision: 1 };
  });

  const storage = {
    conversationScopes: {
      read: vi.fn(async (scopeId: string) => scopes.get(scopeId) ?? null),
      commit: commitScope,
    },
    conversations: {
      list: vi.fn(async (scopeId: string) => ({
        items: (conversations.get(scopeId) ?? []).map(({ sessionId, metadata }) => ({ sessionId, metadata })),
        nextCursor: undefined,
      })),
      read: vi.fn(async (scopeId: string, sessionId: string) => {
        const list = conversations.get(scopeId) ?? [];
        const found = list.find((item) => item.sessionId === sessionId);
        return found ? { revision: 1, ...found } : null;
      }),
      commit: commitConversation,
      remove: removeConversation,
    },
  } as unknown as PulseStorage;

  return { storage, commitScope, commitConversation, removeConversation };
}

describe('createWebSessionClient', () => {
  it('lists previous and current sessions across workspaces via listAllSessions', async () => {
    const { storage } = makeMockStorage();
    const client = createWebSessionClient(
      { endpoint: 'https://vps.example', token: 'tok', role: 'admin', clientId: 'c1', senderName: 'Alice' },
      async () => storage,
      () => 'ws-1',
    );

    const result = await client.listAllSessions({ 'ws-1': 'Main WS', 'ws-2': 'Second WS' });
    expect(result.ok).toBe(true);
    const ws1 = result.groups?.find((g) => g.workspaceId === 'ws-1');
    expect(ws1?.workspaceName).toBe('Main WS');
    expect(ws1?.sessions.map((s) => s.sessionId)).toEqual(['vps-new', 'vps-old']);
    expect(ws1?.sessions.find((s) => s.sessionId === 'vps-new')?.isCurrent).toBe(true);
    expect(ws1?.sessions.find((s) => s.sessionId === 'vps-old')?.isCurrent).toBe(false);
    expect(result.groups?.find((g) => g.workspaceId === 'ws-2')?.sessions.map((s) => s.sessionId)).toEqual([
      'vps-other',
    ]);
  });

  it('restricts listAllSessions to the shared workspace when using a share token', async () => {
    const { storage } = makeMockStorage();
    const client = createWebSessionClient(
      {
        endpoint: 'https://vps.example',
        token: 'tok',
        role: 'collaborator',
        workspaceId: 'ws-1',
        clientId: 'c1',
        senderName: 'Bob',
      },
      async () => storage,
      () => 'ws-1',
    );

    const result = await client.listAllSessions({ 'ws-1': 'Main WS', 'ws-2': 'Second WS' });
    expect(result.ok).toBe(true);
    expect(result.groups?.map((g) => g.workspaceId)).toEqual(['ws-1']);
  });

  it('keeps an unsent workspace draft local when returning from another project', async () => {
    const { storage, commitScope } = makeMockStorage();
    const client = createWebSessionClient(
      { endpoint: 'https://vps.example', token: 'tok', role: 'admin', clientId: 'c1', senderName: 'Alice' },
      async () => storage,
      () => 'empty',
    );
    const ref = { scope: { kind: 'workspace' as const, workspaceId: 'empty' } };
    const draft = await client.getCurrentSession(ref);
    expect(draft.sessionId).toBeTruthy();
    expect(await client.loadSession(ref, draft.sessionId!)).toMatchObject({
      ok: true, messages: [], activeSessionId: draft.sessionId,
    });
    expect(commitScope).not.toHaveBeenCalled();
  });

  it('reads shared history without moving the pointer for a viewer', async () => {
    const { storage, commitScope } = makeMockStorage();
    const client = createWebSessionClient(
      { endpoint: 'https://vps.example', token: 'tok', role: 'viewer', workspaceId: 'ws-1', clientId: 'c1', senderName: 'Bob' },
      async () => storage,
      () => 'ws-1',
    );
    const result = await client.loadSession({ scope: { kind: 'workspace', workspaceId: 'ws-1' } }, 'vps-old');
    expect(result.messages).toHaveLength(2);
    expect(commitScope).not.toHaveBeenCalled();
  });

  it('loads a previous session and updates currentSessionId', async () => {
    const { storage, commitScope } = makeMockStorage();
    const client = createWebSessionClient(
      { endpoint: 'https://vps.example', token: 'tok', role: 'admin', clientId: 'c1', senderName: 'Alice' },
      async () => storage,
      () => 'ws-1',
    );

    const loaded = await client.loadSession({ scope: { kind: 'workspace', workspaceId: 'ws-1' } }, 'vps-old');
    expect(loaded.ok).toBe(true);
    expect(loaded.activeSessionId).toBe('vps-old');
    expect(loaded.messages?.length).toBe(2);
    expect(commitScope).toHaveBeenCalledWith(
      expect.objectContaining({ scopeId: 'ws-1', currentSessionId: 'vps-old' }),
    );
  });

  it('renames, pins, branches, rewinds, searches, and deletes sessions', async () => {
    const { storage, removeConversation } = makeMockStorage();
    const client = createWebSessionClient(
      { endpoint: 'https://vps.example', token: 'tok', role: 'admin', clientId: 'c1', senderName: 'Alice' },
      async () => storage,
      () => 'ws-1',
      async () => [
        { id: 'ws-1', name: 'Main WS' },
        { id: 'ws-2', name: 'Second WS' },
      ],
    );
    const scopeRef = { scope: { kind: 'workspace' as const, workspaceId: 'ws-1' } };

    const renamed = await client.renameSession(scopeRef, 'vps-old', 'Renamed Chat');
    expect(renamed.ok).toBe(true);

    const pinned = await client.setSessionPinned(scopeRef, 'vps-old', true);
    expect(pinned.ok).toBe(true);

    const listed = await client.listSessions(scopeRef);
    expect(listed.sessions?.[0]?.sessionId).toBe('vps-old');
    expect(listed.sessions?.[0]?.title).toBe('Renamed Chat');
    expect(listed.sessions?.[0]?.pinned).toBe(true);

    // Search by title and by content
    const titleSearch = await client.searchSessions('Renamed', 5, 'title');
    expect(titleSearch.ok).toBe(true);
    expect(titleSearch.hits?.map((h) => h.sessionId)).toEqual(['vps-old']);

    const contentSearch = await client.searchSessions('hello', 5, 'content');
    expect(contentSearch.ok).toBe(true);
    expect(contentSearch.hits?.map((h) => h.sessionId)).toEqual(['vps-old']);

    // Branch from first message of vps-old
    const branched = await client.branchSession(scopeRef, 1, 'vps-old');
    expect(branched.ok).toBe(true);
    expect(branched.sourceSessionId).toBe('vps-old');
    expect(branched.messages).toHaveLength(1);
    expect(branched.activeSessionId).toBeTruthy();

    // Rewind active session to 0 messages
    const rewound = await client.rewindMessages(scopeRef, 0);
    expect(rewound.ok).toBe(true);

    // Delete vps-old
    const deleted = await client.deleteSession(scopeRef, 'vps-old');
    expect(deleted.ok).toBe(true);
    expect(removeConversation).toHaveBeenCalledWith('ws-1', 'vps-old', expect.any(Number));
  });

  it('blocks session mutations for viewer role', async () => {
    const { storage } = makeMockStorage();
    const client = createWebSessionClient(
      { endpoint: 'https://vps.example', token: 'tok', role: 'viewer', workspaceId: 'ws-1', clientId: 'c1', senderName: 'Viewer' },
      async () => storage,
      () => 'ws-1',
    );
    const scopeRef = { scope: { kind: 'workspace' as const, workspaceId: 'ws-1' } };

    expect((await client.renameSession(scopeRef, 'vps-old', 'Nope')).ok).toBe(false);
    expect((await client.setSessionPinned(scopeRef, 'vps-old', true)).ok).toBe(false);
    expect((await client.deleteSession(scopeRef, 'vps-old')).ok).toBe(false);
    expect((await client.branchSession(scopeRef, 1, 'vps-old')).ok).toBe(false);
    expect((await client.rewindMessages(scopeRef, 0)).ok).toBe(false);
  });

  it('lists and loads sessions from federated saved workspaces on other VPS or share tokens', async () => {
    const primary = makeMockStorage();
    const federated = makeMockStorage();
    mockOpenRemoteStorage.mockResolvedValueOnce(federated.storage);
    mockReadSavedWebWorkspaces.mockReturnValue([
      {
        workspaceId: 'ws-2',
        workspaceName: 'wayzao',
        endpoint: 'https://vps-b.example',
        token: 'tok-wayzao',
        role: 'collaborator',
      },
    ]);

    try {
      const client = createWebSessionClient(
        {
          endpoint: 'https://vps-a.example',
          token: 'tok-primary',
          role: 'collaborator',
          workspaceId: 'ws-1',
          workspaceName: 'Pulse Canvas',
          clientId: 'c1',
          senderName: 'Alice',
        },
        async () => primary.storage,
        () => 'ws-1',
      );

      const all = await client.listAllSessions({ 'ws-1': 'Pulse Canvas', 'ws-2': 'wayzao' });
      expect(all.ok).toBe(true);
      expect(mockOpenRemoteStorage).toHaveBeenCalledWith({
        endpoint: 'https://vps-b.example',
        token: 'tok-wayzao',
        timeoutMs: 5_000,
        knownGeneration: '',
      });
      const wayzaoGroup = all.groups?.find((g) => g.workspaceId === 'ws-2');
      expect(wayzaoGroup?.workspaceName).toBe('wayzao');
      expect(wayzaoGroup?.sessions.map((s) => s.sessionId)).toEqual(['vps-other']);

      const loaded = await client.loadCrossWorkspaceSession('__global_chat__', 'ws-2', 'vps-other');
      expect(loaded.ok).toBe(true);
      expect(federated.storage.conversations.read).toHaveBeenCalledWith('ws-2', 'vps-other');
    } finally {
      mockReadSavedWebWorkspaces.mockReturnValue([]);
    }
  });

  it('uses readTail with compactToolsMaxChars and caches unchanged revisions across loads', async () => {
    const { storage } = makeMockStorage();
    const readTail = vi
      .fn()
      .mockResolvedValueOnce({
        generation: 'gen-1',
        scopeId: 'ws-1',
        sessionId: 'vps-old',
        revision: 7,
        metadata: {},
        totalMessages: 2,
        hasMore: false,
        messages: [
          { id: 'm-1', role: 'user', content: 'hello', timestamp: 900 },
          { id: 'm-2', role: 'assistant', content: 'hi', timestamp: 1000 },
        ],
      })
      .mockResolvedValueOnce({
        generation: 'gen-1',
        scopeId: 'ws-1',
        sessionId: 'vps-old',
        revision: 7,
        metadata: {},
        totalMessages: 2,
        hasMore: false,
        unchanged: true,
        messages: [],
      });
    (storage.conversations as unknown as { readTail: typeof readTail }).readTail = readTail;

    const client = createWebSessionClient(
      { endpoint: 'https://vps.example', token: 'tok', role: 'admin', clientId: 'c1', senderName: 'Alice' },
      async () => storage,
      () => 'ws-1',
    );
    const scopeRef = { scope: { kind: 'workspace' as const, workspaceId: 'ws-1' } };

    const first = await client.loadSession(scopeRef, 'vps-old');
    expect(first.ok).toBe(true);
    expect(first.messages).toHaveLength(2);
    expect(readTail).toHaveBeenNthCalledWith(1, 'ws-1', 'vps-old', {
      tailLimit: 40,
      compactToolsMaxChars: 2048,
    });

    const second = await client.loadSession(scopeRef, 'vps-old');
    expect(second.ok).toBe(true);
    expect(second.messages).toHaveLength(2);
    expect(readTail).toHaveBeenNthCalledWith(2, 'ws-1', 'vps-old', {
      tailLimit: 40,
      compactToolsMaxChars: 2048,
      knownRevision: 7,
    });
    expect(storage.conversations.read).not.toHaveBeenCalled();
  });

  it('loads earlier paginated messages and translates branch/rewind indices by window offset', async () => {
    const { storage, commitConversation } = makeMockStorage();
    const readTail = vi
      .fn()
      .mockResolvedValueOnce({
        generation: 'gen-1',
        scopeId: 'ws-1',
        sessionId: 'vps-old',
        revision: 9,
        metadata: {},
        totalMessages: 100,
        firstPosition: 60,
        hasMore: true,
        messages: [
          { id: 'm-60', role: 'user', content: 'msg 60', timestamp: 100 },
          { id: 'm-61', role: 'assistant', content: 'msg 61', timestamp: 101 },
        ],
      })
      .mockResolvedValueOnce({
        generation: 'gen-1',
        scopeId: 'ws-1',
        sessionId: 'vps-old',
        revision: 9,
        metadata: {},
        totalMessages: 100,
        firstPosition: 20,
        hasMore: true,
        messages: [
          { id: 'm-20', role: 'user', content: 'msg 20', timestamp: 50 },
        ],
      });
    (storage.conversations as unknown as { readTail: typeof readTail }).readTail = readTail;

    const client = createWebSessionClient(
      { endpoint: 'https://vps.example', token: 'tok', role: 'admin', clientId: 'c1', senderName: 'Alice' },
      async () => storage,
      () => 'ws-1',
    );
    const scopeRef = { scope: { kind: 'workspace' as const, workspaceId: 'ws-1' } };

    const loaded = await client.loadSession(scopeRef, 'vps-old');
    expect(loaded.ok).toBe(true);
    expect(loaded.firstPosition).toBe(60);
    expect(loaded.hasMore).toBe(true);

    const earlier = await client.loadEarlierMessages?.(scopeRef, 'vps-old', 60, 40);
    expect(earlier?.ok).toBe(true);
    expect(earlier?.firstPosition).toBe(20);
    expect(earlier?.hasMore).toBe(true);
    expect(earlier?.messages).toHaveLength(1);
    expect(readTail).toHaveBeenNthCalledWith(2, 'ws-1', 'vps-old', {
      tailLimit: 40,
      beforePosition: 60,
      compactToolsMaxChars: 2048,
    });

    // Window offset is now 20, so branching at visible index 1 targets absolute index 21 (clamped to full length 2 in mock).
    const branched = await client.branchSession(scopeRef, 1, 'vps-old');
    expect(branched.ok).toBe(true);
    expect(commitConversation).toHaveBeenCalled();
  });
});
