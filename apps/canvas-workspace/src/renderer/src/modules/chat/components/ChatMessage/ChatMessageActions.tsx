import { memo, useCallback, useState } from 'react';
import { CheckIcon, CopyIcon } from '../../../../components/icons';
import { useI18n } from '../../../../i18n';
import { copyTextToClipboard } from '../../../../utils/clipboard';

export const CopyMessageButton = memo(({ content }: { content: string }) => {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const handleCopy = useCallback(async () => {
    try {
      await copyTextToClipboard(content);
    } catch {
      return;
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  }, [content]);

  return (
    <button
      type="button"
      className={`chat-message-toolbar-btn chat-message-toolbar-btn--icon${copied ? ' chat-message-toolbar-btn--copied' : ''}`}
      title={copied ? t('chat.copied') : t('chat.copyMessageMarkdown')}
      aria-label={t('chat.copyMessage')}
      onClick={handleCopy}
    >
      {copied ? <CheckIcon size={12} strokeWidth={1.8} /> : <CopyIcon size={12} />}
    </button>
  );
});
CopyMessageButton.displayName = 'CopyMessageButton';
