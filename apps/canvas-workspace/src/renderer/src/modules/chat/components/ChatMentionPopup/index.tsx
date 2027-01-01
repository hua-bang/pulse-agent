import { useEffect, useRef } from 'react';
import './index.css';
import { isH5AgentTab } from '../../../../shared/canvasMotion';
import '../../mentions/mentionChip.css';
import { MENTION_GROUP_LABEL_KEY, getMentionGroupKey } from './constants';
import type { MentionItem } from '../../../../types';
import { MentionNodeIcon, tabMentionIconType } from '../../mentions/mentions';
import { roleColorSoft } from '../../../../utils/roleColors';
import { useI18n } from '../../../../i18n';
import { SessionTitle } from '../SessionTitle';
import { sessionTitleText } from '../utils/sessionTitle';
import { pluginMentionIconMarkup } from '../../mentions/pluginMentionIcons';
import { GlobalMcpAppTile } from '../../../mcp-apps/global-apps';
import { AgentIcon } from '../../../coding-agent/icon';
import { SpinnerIcon } from '../../../../components/icons';

interface ChatMentionPopupProps {
  mentionItems: MentionItem[];
  mentionIndex: number;
  isLoading?: boolean;
  onSelectMention: (item: MentionItem) => void;
  onMentionIndexChange: (index: number) => void;
}

export const CHAT_MENTION_LISTBOX_ID = 'chat-mention-listbox';
export const chatMentionOptionId = (index: number): string => `chat-mention-option-${index}`;

export const ChatMentionPopup = ({
  mentionItems,
  mentionIndex,
  isLoading = false,
  onSelectMention,
  onMentionIndexChange,
}: ChatMentionPopupProps) => {
  const { t, language } = useI18n();
  const popupRef = useRef<HTMLDivElement>(null);

  // Keep the keyboard-highlighted row visible — the popup scrolls at
  // max-height 240px, so arrowing past the fold must follow the selection.
  useEffect(() => {
    const active = popupRef.current?.querySelector('.chat-mention-item--active');
    active?.scrollIntoView({ block: 'nearest' });
  }, [mentionIndex]);

  return (
    <div className="chat-mention-popup" ref={popupRef}>
      {isLoading ? (
        <div className="chat-mention-status" role="status" aria-live="polite">
          <span className="chat-mention-status-spinner" aria-hidden="true">
            <SpinnerIcon size={14} className="chat-spin" />
          </span>
          <span>{t('chat.mention.searching')}</span>
        </div>
      ) : mentionItems.length === 0 ? (
        <div className="chat-mention-status" role="status">
          {t('chat.mention.noResults')}
        </div>
      ) : null}
      <div
        id={CHAT_MENTION_LISTBOX_ID}
        role="listbox"
        aria-label={t('chat.mention.suggestions')}
        aria-busy={isLoading}
      >
        {!isLoading && mentionItems.map((item, index) => {
        const pluginIcon = item.type === 'plugin'
          ? pluginMentionIconMarkup(item.label, item.pluginIconKey, 16)
          : '';
        const groupKey = getMentionGroupKey(item);
        const previousGroupKey = index > 0 ? getMentionGroupKey(mentionItems[index - 1]) : null;
        const worker = item.type === 'worker' && isH5AgentTab();
        const followUp = Boolean(item.workerPtySessionId);
        const showHeader = previousGroupKey !== groupKey ||
          (worker && followUp !== Boolean(mentionItems[index - 1]?.workerPtySessionId));
        const workerHeading = language === 'zh'
          ? (followUp ? '追问已有 Worker' : '指派新 Worker')
          : (followUp ? 'Follow up with a Worker' : 'Assign a new Worker');
        const nodeType = item.type === 'role'
          ? 'role'
          : item.type === 'workspace'
            ? 'workspace'
            : item.type === 'plugin'
              ? 'plugin'
            : item.type === 'skill'
              ? 'skill'
              : item.type === 'folder'
                ? 'folder'
                : item.type === 'session'
                  ? 'session'
                  : item.type === 'tab'
                    ? tabMentionIconType(item.tab?.kind)
                    : item.type === 'node'
                      ? item.nodeType ?? 'file'
                      : 'file';

        return (
          <div
            key={`${item.type}-${item.nodeType ?? ''}-${item.workspaceId ?? ''}-${item.label}-${index}`}
            role="presentation"
          >
            {showHeader && (
              <div className="chat-mention-group-header" role="presentation">
                {worker ? workerHeading : t(MENTION_GROUP_LABEL_KEY[groupKey])}
              </div>
            )}
            <button
              type="button"
              id={chatMentionOptionId(index)}
              role="option"
              data-worker-mention={worker || undefined}
              aria-selected={index === mentionIndex}
              tabIndex={-1}
              className={`chat-mention-item${item.type === 'session' ? ' chat-mention-item--session' : ''}${index === mentionIndex ? ' chat-mention-item--active' : ''}`}
              title={item.type === 'session' && item.description ? `${sessionTitleText(item.label)} · ${item.description}` : undefined}
              onMouseDown={(event) => {
                event.preventDefault();
                onSelectMention(item);
              }}
              onMouseEnter={() => onMentionIndexChange(index)}
            >
              {item.type !== 'skill' && (
                <span
                  className="chat-mention-item-icon"
                  style={item.type === 'role' && item.roleColor
                    ? { color: item.roleColor, background: roleColorSoft(item.roleColor) }
                    : undefined}
                >
                  {item.type === 'worker'
                    ? <AgentIcon id={item.workerAgentType ?? 'claude-code'} size={15} />
                    : item.type === 'node' && item.nodeType === 'agent' && item.nodeAgentType
                    ? <AgentIcon id={item.nodeAgentType} size={15} />
                    : item.type === 'app' && item.app
                    ? <GlobalMcpAppTile title={item.label} icon={item.app.icon} size={16} />
                    : item.type === 'tag'
                    ? <span className="chat-mention-chip-hash">#</span>
                    : pluginIcon
                      ? <span className="chat-plugin-brand-icon" dangerouslySetInnerHTML={{ __html: pluginIcon }} />
                    : <MentionNodeIcon size={14} nodeType={nodeType} />}
                </span>
              )}
              <span className="chat-mention-item-label">
                {item.type === 'session' ? <SessionTitle value={item.label} /> : item.label}
              </span>
              {item.description && (!worker || followUp) && (
                <span className="chat-mention-item-description">{item.description}</span>
              )}
            </button>
          </div>
        );
        })}
      </div>
    </div>
  );
};
