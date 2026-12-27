import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type SyntheticEvent,
} from 'react';
import type { AgentChatMessage, CanvasNode, ToolCallStatus } from '../../../../types';
import { toFileUrl } from '../../../../utils/fileUrl';
import { useRoleColors, useRoleNameColors } from '../../mentions/roleMentionItems';
import { renderMdWithMentions } from '../../mentions/mentions';
import { isImeComposing } from '../../../../utils/ime';
import { renderMermaidIn } from '../../../../utils/mermaid';
import { formatAbsoluteTime, formatRelativeTime } from '../utils/time';
import { parseGeneratedImage } from './GeneratedImageActions';
import type { LightboxImage } from '../ChatImageLightbox';
import { useI18n } from '../../../../i18n';
import { useHighlighterVersion } from '../../../../utils/syntaxHighlighter';

interface Options {
  message: AgentChatMessage;
  index: number;
  isStreaming: boolean;
  loading: boolean;
  tools?: ToolCallStatus[];
  nodes?: CanvasNode[];
  rootFolder?: string;
  onEditUserMessage?: (index: number, newContent: string) => Promise<boolean> | void;
  onRegenerate?: (index: number) => Promise<boolean> | void;
  /** A later user turn exists, so edit/regenerate would remove messages. */
  hasLaterTurns?: boolean;
  getLaterMessageCount?: (index: number) => number;
}

export interface GeneratedChatImage {
  key: string;
  src: string;
  outputPath: string;
  title?: string;
}

export const useChatMessageController = ({
  message,
  index,
  isStreaming,
  loading,
  tools,
  nodes,
  rootFolder,
  onEditUserMessage,
  onRegenerate,
  hasLaterTurns = false,
  getLaterMessageCount,
}: Options) => {
  const { t, language } = useI18n();
  const roleColors = useRoleColors();
  const roleNames = useRoleNameColors();
  const highlighterVersion = useHighlighterVersion();
  // OrderedChatContent owns block rendering; the compatibility text projection
  // must not also be parsed into HTML that this message never displays.
  const usesLegacyAssistantHtml = message.role === 'assistant' && !message.contentBlocks;
  // A streaming reply renders through StreamingMarkdown, which takes this
  // renderer; the whole-message HTML is built once the stream ends.
  const renderAssistantStreaming = useCallback(
    (markdown: string) => renderMdWithMentions(markdown, nodes, { streaming: true, rootFolder, roleColors, roleNames }),
    [nodes, rootFolder, roleColors, roleNames, highlighterVersion],
  );
  const assistantHtml = useMemo(
    () => (usesLegacyAssistantHtml && !isStreaming
      ? renderMdWithMentions(message.content, nodes, { rootFolder, roleColors, roleNames })
      : ''),
    [usesLegacyAssistantHtml, message.content, nodes, isStreaming, rootFolder, roleColors, roleNames, highlighterVersion],
  );
  const userHtml = useMemo(
    () => (message.role === 'user'
      ? renderMdWithMentions(message.content, nodes, { rootFolder, roleColors })
      : ''),
    [message.role, message.content, nodes, rootFolder, roleColors, highlighterVersion],
  );
  const showCopyToolbar = !isStreaming && !!message.content;
  const relativeTime = formatRelativeTime(message.timestamp, language);
  const absoluteTime = formatAbsoluteTime(message.timestamp);
  const speakerLabel = message.speakerRoleName
    ?? (message.role === 'assistant' ? t('chat.assistantSpeaker') : t('chat.userSpeaker'));
  const [isEditing, setIsEditing] = useState(false);
  const [editValue, setEditValue] = useState('');
  // Live tool details start open; the user can still collapse them.
  const [liveToolDetailsOpen, setLiveToolDetailsOpen] = useState(true);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [confirmingRegenerate, setConfirmingRegenerate] = useState(false);
  const canEdit = message.role === 'user' && !!onEditUserMessage && !loading && !isStreaming;
  const canRegenerate = message.role === 'assistant'
    && !!onRegenerate
    && !loading
    && !isStreaming
    && !message.turnStatus;
  const canRecoverTurn = !!onRegenerate && !loading && !isStreaming;

  const handleStartEdit = useCallback(() => {
    setEditValue(message.content);
    setIsEditing(true);
  }, [message.content]);
  const handleCancelEdit = useCallback(() => setIsEditing(false), []);
  const handleSaveEdit = useCallback(async () => {
    if (!onEditUserMessage) return;
    const trimmed = editValue.trim();
    if (!trimmed) return;
    const accepted = await onEditUserMessage(index, trimmed);
    if (accepted !== false) setIsEditing(false);
  }, [editValue, index, onEditUserMessage]);
  const handleEditKeyDown = useCallback((event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      handleCancelEdit();
    } else if (event.key === 'Enter' && !event.shiftKey) {
      // Same keys as the composer: Enter sends, Shift+Enter adds a line.
      event.preventDefault();
      void handleSaveEdit();
    }
  }, [handleCancelEdit, handleSaveEdit]);
  // Regenerating an older turn cuts the conversation there; ask first.
  const handleRegenerate = useCallback(() => {
    if (!onRegenerate) return;
    if (hasLaterTurns) {
      setConfirmingRegenerate(true);
      return;
    }
    void onRegenerate(index);
  }, [hasLaterTurns, index, onRegenerate]);
  const handleConfirmRegenerate = useCallback(() => {
    setConfirmingRegenerate(false);
    if (onRegenerate) void onRegenerate(index);
  }, [index, onRegenerate]);
  const handleCancelRegenerate = useCallback(() => setConfirmingRegenerate(false), []);
  const confirmRegenerateVisible = confirmingRegenerate && hasLaterTurns && !loading && !isStreaming;
  const laterMessageCount = (isEditing || confirmRegenerateVisible) && hasLaterTurns
    ? getLaterMessageCount?.(index) ?? 0
    : 0;
  const handleImageError = useCallback((event: SyntheticEvent<HTMLImageElement>) => {
    event.currentTarget.closest('.chat-message-image-card')?.classList.add('chat-message-image-card--broken');
  }, []);
  const generatedImages = useMemo<GeneratedChatImage[]>(() => {
    if (message.role !== 'assistant' || !tools) return [];
    return tools.flatMap(tool => {
      const image = parseGeneratedImage(tool.result);
      return image?.outputPath ? [{
        key: `generated-${tool.id}`,
        src: toFileUrl(image.outputPath),
        outputPath: image.outputPath,
        title: image.title,
      }] : [];
    });
  }, [message.role, tools]);
  const attachmentCount = message.attachments?.length ?? 0;
  const lightboxImages = useMemo<LightboxImage[]>(() => [
    ...(message.attachments ?? []).map(attachment => ({
      src: toFileUrl(attachment.path),
      filePath: attachment.path,
      caption: attachment.fileName,
    })),
    ...generatedImages.map(image => ({
      src: image.src,
      filePath: image.outputPath,
      caption: image.title,
    })),
  ], [message.attachments, generatedImages]);
  const handleImageKeyOpen = useCallback((event: KeyboardEvent<HTMLImageElement>, openIndex: number) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    setLightboxIndex(openIndex);
  }, []);
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!isStreaming) renderMermaidIn(bodyRef.current);
  }, [assistantHtml, userHtml, isStreaming]);

  return {
    absoluteTime,
    assistantHtml,
    renderAssistantStreaming,
    attachmentCount,
    bodyRef,
    canEdit,
    canRecoverTurn,
    canRegenerate,
    confirmRegenerateVisible,
    editValue,
    generatedImages,
    handleCancelEdit,
    handleCancelRegenerate,
    handleConfirmRegenerate,
    handleEditKeyDown,
    handleImageError,
    handleImageKeyOpen,
    handleRegenerate,
    handleSaveEdit,
    handleStartEdit,
    isEditing,
    laterMessageCount,
    lightboxImages,
    lightboxIndex,
    liveToolDetailsOpen,
    relativeTime,
    setEditValue,
    setLightboxIndex,
    setLiveToolDetailsOpen,
    showCopyToolbar,
    speakerLabel,
    userHtml,
  };
};
