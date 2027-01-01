import './index.css';
import { ChatView } from '../ChatView';
import { SharedChatRoomBar } from '../ChatPanel/SharedChatRoomBar';
import { useH5PromptHandoff } from '../ChatPanel/hooks/usePanelMentions';
import { useSharedChatRoom } from '../ChatPanel/hooks/useSharedChatRoom';
import { ChatPageRail, ChatPageTopbar } from './ChatPageNavigationChrome';
import type { ChatPageBodyProps } from './types';
import { useChatPageBodyController } from './useChatPageBodyController';

export type { ChatPageBodyProps } from './types';

export const ChatPageBody = (props: ChatPageBodyProps) => {
  const controller = useChatPageBodyController(props);
  const { viewProps, chatRoom } = controller;
  const { workspaceId, conversationKey, messages, loading, streamingTools } = viewProps.thread;
  useH5PromptHandoff(conversationKey, chatRoom.sendMessage);
  const sharedRoom = useSharedChatRoom({
    workspaceId,
    conversationId: conversationKey ?? '',
    messages,
    streamingTools,
    loading,
    input: viewProps.composer.input,
    mentionOpen: viewProps.composer.mentionOpen,
    onSubmit: viewProps.composer.onSubmit,
    onQueue: viewProps.composer.onQueue,
    onKeyDown: viewProps.composer.onKeyDown,
    sendMessage: chatRoom.sendMessage,
    clearInput: chatRoom.clearInput,
    reloadSession: chatRoom.reloadSession,
  });
  const hasSharedRoomBar =
    sharedRoom.chatRoomActive && (sharedRoom.queue.length > 0 || sharedRoom.typingPeers.length > 0);

  return (
    <div className="chat-page">
      {controller.showRail && (
        <ChatPageRail collapsed={controller.railCollapsed} rail={controller.sessionRail} />
      )}
      <div className="chat-page-main">
        <ChatPageTopbar {...controller.topbar} />
        <ChatView
          {...viewProps}
          thread={{
            ...viewProps.thread,
            messages: sharedRoom.displayMessages,
            peerStreaming: sharedRoom.peerStreaming,
          }}
          composer={{
            ...viewProps.composer,
            onSubmit: sharedRoom.onSubmit,
            onQueue: sharedRoom.onQueue,
            onKeyDown: sharedRoom.onKeyDown,
          }}
          chrome={{
            ...viewProps.chrome,
            composerAccessory: hasSharedRoomBar ? (
              <SharedChatRoomBar
                active={sharedRoom.chatRoomActive}
                typingPeers={sharedRoom.typingPeers}
                queue={sharedRoom.queue}
                onCancelQueued={sharedRoom.cancelQueued}
              />
            ) : undefined,
          }}
        />
      </div>
    </div>
  );
};
