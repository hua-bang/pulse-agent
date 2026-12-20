import { Command } from 'commander';
import { withSqliteCanvas } from '../core/sqlite-store';
import { output, errorOutput } from '../output';
import { getWorkspaceCommandOptions } from './options';

const GLOBAL_CHAT_SCOPE_ID = '__global_chat__';

interface SessionSummary {
  id: string;
  scope: 'workspace' | 'global';
  scopeId: string;
  title: string;
  messageCount: number;
  updatedAt?: number;
}

interface SessionMessage {
  role: string;
  content: string;
  timestamp?: number;
}

function parseSessionTarget(raw: string, forceGlobal: boolean): { id: string; preferGlobal: boolean } {
  const trimmed = raw.trim();
  if (trimmed.startsWith('session:global:')) {
    return { id: trimmed.slice('session:global:'.length), preferGlobal: true };
  }
  if (trimmed.startsWith('session:')) {
    return { id: trimmed.slice('session:'.length), preferGlobal: forceGlobal };
  }
  return { id: trimmed, preferGlobal: forceGlobal };
}

function extractMessageText(message: Record<string, unknown>): string {
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
          return (part as { text: string }).text;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function formatSessionListText(items: SessionSummary[]): string {
  if (items.length === 0) return 'No sessions found.';
  return items
    .map((item) => `[${item.scope}] ${item.id}  ${item.title} (${item.messageCount} messages)`)
    .join('\n');
}

function formatSessionReadText(data: {
  id: string;
  scope: string;
  title: string;
  messages: SessionMessage[];
}): string {
  const header = `# ${data.title} (${data.scope}:${data.id})\n`;
  if (data.messages.length === 0) return `${header}\n(no messages)`;
  const body = data.messages
    .map((m) => `## ${m.role}\n${m.content}`)
    .join('\n\n');
  return `${header}\n${body}`;
}

export function registerSessionCommands(program: Command): void {
  const session = program
    .command('session')
    .description('List and read Pulse Agent chat sessions for a workspace');

  session
    .command('list')
    .option('--global', 'List Global Agent sessions instead of workspace sessions', false)
    .description('List chat sessions in the workspace (or Global Agent with --global)')
    .action(async function (this: Command, cmdOpts: { global?: boolean }) {
      const { format, storeDir, workspace } = await getWorkspaceCommandOptions(this);
      const scopeId = cmdOpts.global ? GLOBAL_CHAT_SCOPE_ID : workspace;
      const scopeKind = cmdOpts.global ? 'global' : 'workspace';

      const result = await withSqliteCanvas(storeDir, async (storage) => {
        const items: SessionSummary[] = [];
        let cursor: string | undefined;
        do {
          const page = await storage.conversations.list(scopeId, { cursor, limit: 200 });
          for (const item of page.items) {
            const meta = (item.metadata ?? {}) as { title?: string; messageCount?: unknown; updatedAt?: unknown };
            items.push({
              id: item.sessionId,
              scope: scopeKind,
              scopeId,
              title: typeof meta.title === 'string' && meta.title.trim() ? meta.title.trim() : item.sessionId,
              messageCount: typeof meta.messageCount === 'number' ? meta.messageCount : 0,
              updatedAt: typeof meta.updatedAt === 'number' ? meta.updatedAt : undefined,
            });
          }
          cursor = page.nextCursor;
        } while (cursor !== undefined);
        return items;
      });

      if (!result.active) {
        errorOutput('SQLite storage is not active for this store directory.', { code: 'storage_unavailable' });
      }
      output({ scope: scopeKind, scopeId, sessions: result.value }, format, () => formatSessionListText(result.value));
    });

  session
    .command('read <sessionId>')
    .option('--global', 'Read from Global Agent scope', false)
    .option('--limit <n>', 'Return only the last N messages')
    .description('Read messages from a chat session (accepts <id>, session:<id>, or session:global:<id>)')
    .action(async function (this: Command, rawSessionId: string, cmdOpts: { global?: boolean; limit?: string }) {
      const { format, storeDir, workspace } = await getWorkspaceCommandOptions(this);
      const { id, preferGlobal } = parseSessionTarget(rawSessionId, Boolean(cmdOpts.global));
      const limit = cmdOpts.limit ? Number.parseInt(cmdOpts.limit, 10) : undefined;

      const result = await withSqliteCanvas(storeDir, async (storage) => {
        const scopes: Array<{ scope: 'workspace' | 'global'; scopeId: string }> = preferGlobal
          ? [
              { scope: 'global', scopeId: GLOBAL_CHAT_SCOPE_ID },
              { scope: 'workspace', scopeId: workspace },
            ]
          : [
              { scope: 'workspace', scopeId: workspace },
              { scope: 'global', scopeId: GLOBAL_CHAT_SCOPE_ID },
            ];
        for (const candidate of scopes) {
          const record = await storage.conversations.read(candidate.scopeId, id);
          if (record) {
            const meta = (record.metadata ?? {}) as { title?: string };
            const allMessages: SessionMessage[] = (record.messages ?? [])
              .map((m) => {
                const raw = m as Record<string, unknown>;
                return {
                  role: typeof raw.role === 'string' ? raw.role : 'unknown',
                  content: extractMessageText(raw),
                  timestamp: typeof raw.timestamp === 'number' ? raw.timestamp : undefined,
                };
              })
              .filter((m) => m.content.trim().length > 0);
            const messages = limit && Number.isFinite(limit) && limit > 0
              ? allMessages.slice(-limit)
              : allMessages;
            return {
              id: record.sessionId,
              scope: candidate.scope,
              scopeId: candidate.scopeId,
              title: typeof meta.title === 'string' && meta.title.trim() ? meta.title.trim() : record.sessionId,
              totalMessages: allMessages.length,
              messages,
            };
          }
        }
        return null;
      });

      if (!result.active) {
        errorOutput('SQLite storage is not active for this store directory.', { code: 'storage_unavailable' });
      }
      if (!result.value) {
        errorOutput(`Session not found: ${id}`, { code: 'session_not_found' });
      }
      output(result.value, format, () => formatSessionReadText(result.value!));
    });
}
