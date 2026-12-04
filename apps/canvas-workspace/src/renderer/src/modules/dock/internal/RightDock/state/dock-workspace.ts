import { GLOBAL_CHAT_STORE_ID } from '../../../../../../../shared/agent-chat';

export function resolveDockWorkspaceId(
  activeView: string,
  activeCanvasWorkspaceId: string,
  chatWorkspaceId: string | null,
): string {
  if (activeView === 'chat') return chatWorkspaceId ?? GLOBAL_CHAT_STORE_ID;
  if (activeView === 'canvas' || activeView === 'nodes' || activeView === 'graph') {
    return activeCanvasWorkspaceId;
  }
  return GLOBAL_CHAT_STORE_ID;
}
