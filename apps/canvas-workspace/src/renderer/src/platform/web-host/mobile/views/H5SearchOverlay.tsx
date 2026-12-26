import { useEffect, useMemo, useRef, useState } from 'react';
import { useH5EnglishUi, useH5ModalLifecycle } from './useH5ViewHooks';

export interface H5SearchSessionItem {
  workspaceId: string;
  workspaceName: string;
  sessionId: string;
  title: string;
  preview: string;
  timeLabel: string;
}

export interface H5SearchOverlayProps {
  open: boolean;
  items: readonly H5SearchSessionItem[];
  onClose: () => void;
  onSelect: (workspaceId: string, sessionId: string) => void;
}

export function H5SearchOverlay({ open, items, onClose, onSelect }: H5SearchOverlayProps) {
  const [query, setQuery] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const en = useH5EnglishUi();
  useH5ModalLifecycle(open, onClose);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    const id = window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => window.cancelAnimationFrame(id);
  }, [open]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items.slice(0, 30);
    return items.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        item.preview.toLowerCase().includes(q) ||
        item.workspaceName.toLowerCase().includes(q),
    );
  }, [items, query]);

  if (!open) return null;

  return (
    <div
      className="pulse-h5-search-modal"
      data-h5-search-modal
      role="dialog"
      aria-modal="true"
      aria-label={en ? 'Search conversations' : '搜索会话'}
    >
      <div className="pulse-h5-search-head">
        <div className="pulse-h5-pill-search">
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
          >
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
          <input
            ref={inputRef}
            type="search"
            aria-label={en ? 'Search conversations' : '搜索会话'}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={en ? 'Search conversations…' : '搜索所有工作区的会话…'}
            autoComplete="off"
          />
        </div>
        <button
          type="button"
          className="pulse-h5-inbox-link-btn"
          data-h5-search-cancel
          onClick={onClose}
        >
          {en ? 'Cancel' : '取消'}
        </button>
      </div>

      <div className="pulse-h5-search-results">
        {filtered.length === 0 ? (
          <div className="pulse-h5-inbox-empty">
            {en ? 'No matching conversations' : '没有匹配的会话'}
          </div>
        ) : (
          filtered.map((item) => (
            <button
              key={`${item.workspaceId}:${item.sessionId}`}
              type="button"
              className="pulse-h5-search-item"
              onClick={() => {
                onClose();
                onSelect(item.workspaceId, item.sessionId);
              }}
            >
              <span className="pulse-h5-search-item-main">
                <span className="pulse-h5-search-item-title">{item.title}</span>
                <span className="pulse-h5-search-item-sub">{item.workspaceName}</span>
              </span>
              <span className="pulse-h5-inbox-row-time">{item.timeLabel}</span>
            </button>
          ))
        )}
      </div>
    </div>
  );
}
