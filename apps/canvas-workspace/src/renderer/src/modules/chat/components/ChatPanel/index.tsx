import './index.css';
import { ChatView } from '../ChatView';
import { SharedChatRoomBar } from './SharedChatRoomBar';
import { useH5PromptHandoff } from './hooks/usePanelMentions';
import { useSharedChatRoom } from './hooks/useSharedChatRoom';
import type { ChatPanelProps } from './types';
import { useChatPanelController } from './useChatPanelController';

export const ChatPanel = (props: ChatPanelProps) => {
  const { chatRoom, ...viewProps } = useChatPanelController(props);
  const { workspaceId, conversationKey, messages, loading, streamingTools } = viewProps.thread;
  useH5PromptHandoff(conversationKey, chatRoom.sendMessage);
  const sharedRoom = useSharedChatRoom({
    editableRef: viewProps.composer.editableRef,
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
  );
};
