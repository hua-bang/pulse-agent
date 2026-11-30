import { useMemo, useState, type RefObject } from 'react';
import { Shuffle } from '@phosphor-icons/react';
import { Button, Popover, SegmentedControl, TextField } from '../../../../components/ui';
import { useI18n } from '../../../../i18n';
import { CURATED_EMOJIS, NAMED_ICONS } from './icon-catalog';
import { NamedGlyph } from './NamedGlyph';
import './index.css';

export interface IconPickerPopoverProps {
  anchorRef: RefObject<HTMLElement>;
  currentIcon?: string;
  onSelect: (icon: string | undefined) => void;
  onClose: () => void;
}

export function IconPickerPopover({ anchorRef, currentIcon, onSelect, onClose }: IconPickerPopoverProps) {
  const { language } = useI18n();
  const isZh = language === 'zh';
  const [tab, setTab] = useState<'emoji' | 'icons'>(currentIcon?.startsWith('icon:') ? 'icons' : 'emoji');
  const [query, setQuery] = useState('');

  const trimmed = query.trim().toLowerCase();

  const filteredEmojis = useMemo(() => {
    if (!trimmed) return CURATED_EMOJIS;
    return CURATED_EMOJIS.filter(
      (item) => item.emoji.includes(trimmed) || item.keywords.toLowerCase().includes(trimmed),
    );
  }, [trimmed]);

  const filteredIcons = useMemo(() => {
    if (!trimmed) return NAMED_ICONS;
    return NAMED_ICONS.filter(
      (item) => item.label.toLowerCase().includes(trimmed) || item.keywords.toLowerCase().includes(trimmed),
    );
  }, [trimmed]);

  const pick = (next: string | undefined) => {
    onSelect(next);
    onClose();
  };

  const pickRandom = () => {
    if (tab === 'icons') {
      const choice = NAMED_ICONS[Math.floor(Math.random() * NAMED_ICONS.length)];
      if (choice) pick(choice.id);
      return;
    }
    const choice = CURATED_EMOJIS[Math.floor(Math.random() * CURATED_EMOJIS.length)];
    if (choice) pick(choice.emoji);
  };

  return (
    <Popover
      anchorRef={anchorRef}
      placement="bottom"
      align="start"
      gap={6}
      ariaLabel={isZh ? '选择图标' : 'Choose icon'}
      className="icon-picker-popover"
      onClose={onClose}
    >
      <div className="icon-picker-header">
        <SegmentedControl
          ariaPattern="tab"
          ariaLabel={isZh ? '图标类型' : 'Icon type'}
          value={tab}
          onChange={(next) => setTab(next as 'emoji' | 'icons')}
          options={[
            { id: 'emoji', label: isZh ? '表情' : 'Emoji' },
            { id: 'icons', label: isZh ? '图标' : 'Icons' },
          ]}
        />
        <div className="icon-picker-actions">
          <Button
            type="button"
            size="xs"
            variant="icon"
            title={isZh ? '随机图标' : 'Random'}
            aria-label={isZh ? '随机图标' : 'Random'}
            onClick={pickRandom}
          >
            <Shuffle size={13} />
          </Button>
          {currentIcon && (
            <Button type="button" size="xs" onClick={() => pick(undefined)}>
              {isZh ? '移除' : 'Remove'}
            </Button>
          )}
        </div>
      </div>

      <div className="icon-picker-search">
        <TextField
          type="text"
          className="icon-picker-search-input"
          value={query}
          placeholder={isZh ? '搜索或直接粘贴任意 Emoji…' : 'Filter or paste any emoji…'}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && query.trim()) {
              e.preventDefault();
              if (tab === 'emoji' && filteredEmojis.length > 0) {
                pick(filteredEmojis[0].emoji);
              } else if (tab === 'icons' && filteredIcons.length > 0) {
                pick(filteredIcons[0].id);
              } else if ([...query.trim()].length <= 2) {
                pick(query.trim());
              }
            }
          }}
        />
      </div>

      <div className="icon-picker-grid">
        {tab === 'emoji'
          ? filteredEmojis.map((item) => (
              <Button
                key={item.emoji}
                type="button"
                variant="icon"
                size="sm"
                className={`icon-picker-cell${currentIcon === item.emoji ? ' icon-picker-cell--selected' : ''}`}
                title={item.emoji}
                aria-label={item.emoji}
                onClick={() => pick(item.emoji)}
              >
                <span className="icon-picker-emoji">{item.emoji}</span>
              </Button>
            ))
          : filteredIcons.map((item) => (
              <Button
                key={item.id}
                type="button"
                variant="icon"
                size="sm"
                className={`icon-picker-cell${currentIcon === item.id ? ' icon-picker-cell--selected' : ''}`}
                title={item.label}
                aria-label={item.label}
                onClick={() => pick(item.id)}
              >
                <NamedGlyph id={item.id} size={16} />
              </Button>
            ))}
      </div>
    </Popover>
  );
}
