export interface AgySessionBaseline {
  sessionIds: string[];
  lastConversationId?: string;
}

export interface AgySessionMatch {
  id: string;
  cwd?: string;
  transcriptPath?: string;
  updatedAtMs?: number;
  source: 'hook' | 'last-cache' | 'disk-diff';
}

export interface AgyHookEnsureResult {
  installed: boolean;
  unchanged?: boolean;
  hooksPath?: string;
  reason?: 'unsupported-platform' | 'disabled-by-user' | 'invalid-hooks-json' | 'write-failed';
}

export interface AgySessionsApi {
  prepare: (
    payload?: { cwd?: string; workspaceId?: string },
  ) => Promise<{
    ok: boolean;
    baseline?: AgySessionBaseline;
    hook?: AgyHookEnsureResult;
    error?: string;
  }>;
  findByToken: (
    payload: { token: string; consume?: boolean; workspaceId?: string },
  ) => Promise<{
    ok: boolean;
    session?: AgySessionMatch;
    error?: string;
  }>;
  detectNew: (
    payload: {
      baselineIds: string[];
      baselineLastConversationId?: string;
      launchStartedAtMs: number;
      cwd?: string;
      workspaceId?: string;
    },
  ) => Promise<{
    ok: boolean;
    session?: AgySessionMatch;
    ambiguous?: boolean;
    error?: string;
  }>;
}
