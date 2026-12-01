import { useCallback, useMemo } from 'react';
import type { AgentContextTabRef, CanvasNode } from '../../../../types';
import {
  buildNodeMentionInsertion,
  buildSessionMentionInsertion,
  buildTabMentionInsertion,
} from '../../../../utils/nodeMention';
import { NodeMentionPicker, useWorkspaceMentionSessions } from '../../../node-mentions';

interface TerminalMentionPickerProps {
  workspaceId: string;
  sessionId: string;
  terminalId: string;
  nodes: CanvasNode[];
  dockTabs?: AgentContextTabRef[];
  /** Closes the picker and returns focus to the terminal. */
  onClose: () => void;
}

/** The ⌘2 picker for a dock terminal: writes a node, dock-tab, or session mention into its PTY. */
export const TerminalMentionPicker = ({
  workspaceId,
  sessionId,
  terminalId,
  nodes,
  dockTabs,
  onClose,
}: TerminalMentionPickerProps) => {
  const write = useCallback((text: string) => {
    window.canvasWorkspace?.pty?.write(sessionId, text);
    onClose();
  }, [onClose, sessionId]);

  // A terminal does not reference itself.
  const tabs = useMemo(
    () => (dockTabs ?? []).filter((tab) => tab.id !== terminalId),
    [dockTabs, terminalId],
  );
  const sessions = useWorkspaceMentionSessions(workspaceId, true);

  return (
    <NodeMentionPicker
      nodes={nodes}
      tabs={tabs}
      sessions={sessions}
      onSelect={(node) => write(buildNodeMentionInsertion(node))}
      onSelectTab={(tab) => write(buildTabMentionInsertion(tab))}
      onSelectSession={(session) => write(buildSessionMentionInsertion(session))}
      onClose={onClose}
    />
  );
};
