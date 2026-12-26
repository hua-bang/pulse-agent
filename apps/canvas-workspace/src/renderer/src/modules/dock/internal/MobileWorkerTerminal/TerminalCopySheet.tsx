import { useState } from 'react';

interface TerminalCopySheetProps {
  zh: boolean;
  screenText: string;
  recentText: string;
  onClose: () => void;
}

async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback.
  }
  try {
    const el = document.createElement('textarea');
    el.value = text;
    el.setAttribute('readonly', 'true');
    el.style.position = 'fixed';
    el.style.left = '-9999px';
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

export const TerminalCopySheet = ({
  zh,
  screenText,
  recentText,
  onClose,
}: TerminalCopySheetProps) => {
  const [scope, setScope] = useState<'screen' | 'recent'>('recent');
  const [copied, setCopied] = useState(false);
  const text = scope === 'screen' ? screenText : recentText;

  const handleCopy = async () => {
    if (!text) return;
    const ok = await writeClipboard(text);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }
  };

  return (
    <div
      className="orca-term__copy-sheet"
      role="dialog"
      aria-modal="true"
      aria-label={zh ? '选择与复制终端文本' : 'Select and copy terminal text'}
    >
      <div className="orca-term__copy-header">
        <div className="orca-term__copy-tabs">
          <button
            type="button"
            className={`orca-term__copy-tab${scope === 'recent' ? ' is-active' : ''}`}
            onClick={() => setScope('recent')}
          >
            {zh ? '最近输出' : 'Recent'}
          </button>
          <button
            type="button"
            className={`orca-term__copy-tab${scope === 'screen' ? ' is-active' : ''}`}
            onClick={() => setScope('screen')}
          >
            {zh ? '当前屏' : 'Screen'}
          </button>
        </div>
        <div className="orca-term__copy-actions">
          <button type="button" className="orca-term__copy-btn is-primary" onClick={() => void handleCopy()}>
            {copied ? (zh ? '已复制' : 'Copied') : zh ? '复制全部' : 'Copy all'}
          </button>
          <button type="button" className="orca-term__copy-btn" onClick={onClose}>
            {zh ? '完成' : 'Done'}
          </button>
        </div>
      </div>
      <pre className="orca-term__copy-body">{text || (zh ? '（暂无输出）' : '(No output)')}</pre>
    </div>
  );
};
