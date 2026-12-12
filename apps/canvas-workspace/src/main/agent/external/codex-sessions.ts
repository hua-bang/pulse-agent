import { ipcMain } from 'electron';
import {
  buildCodexThreadMarkerSql,
  findCodexThreadByMarker,
  getCodexSessionIndexPath,
  getCodexStatePath,
  normalizeCodexThreadRows,
  parseCodexSessionIndex,
  readCodexSessionIndex,
  type CodexSessionIndexEntry,
  type CodexThreadMatch,
} from '@pulse-coder/canvas-agent-tools/codex-sessions';

import { setupAgySessionsIpc } from './agy-sessions';

export {
  buildCodexThreadMarkerSql,
  findCodexThreadByMarker,
  getCodexSessionIndexPath,
  getCodexStatePath,
  normalizeCodexThreadRows,
  parseCodexSessionIndex,
  readCodexSessionIndex,
  type CodexSessionIndexEntry,
  type CodexThreadMatch,
};

export const setupCodexSessionsIpc = () => {
  setupAgySessionsIpc();
  ipcMain.handle(
    'codex-sessions:list',
    async (_event, payload: { updatedAfter?: string } | undefined) => {
      try {
        const sessions = await readCodexSessionIndex(payload?.updatedAfter);
        return { ok: true, sessions };
      } catch (error) {
        return { ok: false, error: String(error) };
      }
    },
  );
  ipcMain.handle(
    'codex-sessions:find-by-marker',
    async (
      _event,
      payload: { marker?: string; updatedAfterMs?: number; cwd?: string } | undefined,
    ) => {
      try {
        if (!payload?.marker) return { ok: false, error: 'missing marker' };
        const result = await findCodexThreadByMarker({
          marker: payload.marker,
          updatedAfterMs: payload.updatedAfterMs,
          cwd: payload.cwd,
        });
        return { ok: true, ...result };
      } catch (error) {
        return { ok: false, error: String(error) };
      }
    },
  );
};
