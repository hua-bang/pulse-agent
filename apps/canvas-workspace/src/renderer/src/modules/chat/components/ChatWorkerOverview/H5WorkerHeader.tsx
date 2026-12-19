import { useState } from 'react';
import { ChevronRightIcon, MoreIcon, RefreshIcon } from '../../../../components/icons';
import { Button, SegmentedControl } from '../../../../components/ui';
import { useI18n } from '../../../../i18n';
import { AgentIcon } from '../../../coding-agent/icon';
import { useChatWorkerOverview, type WorkerOverviewEntry } from './context';
import { getWorkerStatusLabel, getWorkerStopNotice } from './workerStatusFormat';

interface Props {
  entry: WorkerOverviewEntry;
  titleId: string;
  onActionsHost: (host: HTMLDivElement | null) => void;
  view: string;
  desktop: boolean;
  selectView: (view: string) => void;
  canStop: boolean;
  onStop: () => void;
  onDismissConfirm: () => void;
}

export function H5WorkerHeader({
  entry,
  titleId,
  onActionsHost,
  view,
  desktop,
  selectView,
  canStop,
  onStop,
  onDismissConfirm,
}: Props) {
  const ctx = useChatWorkerOverview();
  const zh = useI18n().language === 'zh';
  const [more, setMore] = useState(false);
  const { state, mode, dispatchId } = entry;
  if (!ctx) return null;
  const { closeWorkerDetail: close, refreshWorker: refresh } = ctx;
  const status =
    entry.interactive && state === 'running'
      ? zh
        ? '终端在线'
        : 'Terminal live'
      : getWorkerStatusLabel(state, zh, 0);
  return (
    <>
      <header>
        <Button variant="icon" aria-label={zh ? '返回主对话' : 'Back to chat'} onClick={close}>
          <ChevronRightIcon size={18} className="h5-worker-back" />
        </Button>
        <Button
          className="h5-worker-title"
          variant="icon"
          id={titleId}
          aria-label={`${entry.agentLabel} · ${status} · ${entry.title}`}
          aria-expanded={more}
          onClick={() => {
            onDismissConfirm();
            setMore(!more);
          }}
        >
          <AgentIcon id={entry.agentType} size={18} />
          <span>{entry.agentType === 'agy' ? 'Antigravity' : entry.agentLabel}</span>
          <i className="h5-worker-state" data-state={state} aria-hidden="true" />
          {desktop && <span className="worker-desktop-task">{entry.title}</span>}
        </Button>
        <nav>
          <SegmentedControl
            ariaPattern="tab"
            ariaLabel={zh ? 'Worker 视图' : 'Worker view'}
            options={[
              { id: 'chat', label: zh ? '对话' : 'Chat' },
              { id: 'terminal', label: zh ? '终端' : 'Terminal' },
              ...(desktop ? [{ id: 'split', label: zh ? '并排' : 'Split' }] : []),
            ]}
            value={view}
            onChange={(view) => {
              setMore(false);
              selectView(view);
            }}
          />
        </nav>
        {desktop && <span className="worker-desktop-status">{status}</span>}
        <Button
          variant="icon"
          aria-label={zh ? '任务信息与操作' : 'Worker information and actions'}
          aria-expanded={more}
          onClick={() => {
            onDismissConfirm();
            setMore(!more);
          }}
        >
          <MoreIcon size={19} />
        </Button>
      </header>
      <div className="h5-worker-options" hidden={!more}>
        <strong>{entry.title}</strong>
        <div>
          {entry.agentLabel} · {status}
        </div>
        <small>
          {dispatchId} ·{' '}
          {mode === 'terminal'
            ? 'PTY'
            : mode === 'structured'
              ? zh
                ? '结构化'
                : 'Structured'
              : zh
                ? '模式未知'
                : 'Unknown mode'}
        </small>
        <div className="h5-worker-row">
          <Button onClick={() => void refresh(dispatchId)}>
            <RefreshIcon />
            {zh ? '刷新' : 'Refresh'}
          </Button>
          <Button
            onClick={() => {
              close();
              ctx.locateWorker(dispatchId);
            }}
          >
            {zh ? '定位原消息' : 'Locate'}
          </Button>
          <Button
            variant="danger"
            disabled={!canStop}
            onClick={() => {
              setMore(false);
              onStop();
            }}
          >
            {zh ? '停止' : 'Stop'}
          </Button>
        </div>
        <div ref={onActionsHost} hidden={view === 'chat'} className="h5-terminal-actions" />
        {entry.logLines?.length ? (
          <details className="h5-worker-steps">
            <summary>{zh ? '最近输出（只读）' : 'Recent output (read only)'}</summary>
            <pre>{entry.logLines.join('\n')}</pre>
          </details>
        ) : null}
      </div>
      {entry.stopStatus && <div role="status">{getWorkerStopNotice(entry.stopStatus, zh)}</div>}
    </>
  );
}
