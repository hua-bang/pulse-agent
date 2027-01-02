import { useMemo } from 'react';
import {
  ChevronRightIcon,
  ListLinesIcon,
  MoreIcon,
  RefreshIcon,
  WorkspaceIcon,
} from '../../../../components/icons';
import { Button, SegmentedControl } from '../../../../components/ui';
import { useI18n } from '../../../../i18n';
import { GLOBAL_CHAT_STORE_ID } from '../../../../../../shared/agent-chat';
import { useOptionalAppShell } from '../../../../shared/appShell';
import { requestAddCanvasWorker } from '../../../../shared/canvasNoteRequest';
import { AgentIcon } from '../../../coding-agent/icon';
import { useChatWorkerOverview, type WorkerOverviewEntry } from './context';
import {
  getWorkerStateRank,
  getWorkerStatusLabel,
  getWorkerStopNotice,
} from './workerStatusFormat';

export type WorkerHeaderMenu = 'switcher' | 'options' | null;

interface Props {
  entry: WorkerOverviewEntry;
  titleId: string;
  onActionsHost: (host: HTMLDivElement | null) => void;
  view: string;
  desktop: boolean;
  menu: WorkerHeaderMenu;
  onMenuChange: (next: WorkerHeaderMenu) => void;
  selectView: (view: string) => void;
  canStop: boolean;
  onStop: () => void;
  onDismissConfirm: () => void;
  inline?: boolean;
}

export function H5WorkerHeader({
  entry,
  titleId,
  onActionsHost,
  view,
  desktop,
  menu,
  onMenuChange,
  selectView,
  canStop,
  onStop,
  onDismissConfirm,
  inline = false,
}: Props) {
  const ctx = useChatWorkerOverview();
  const shell = useOptionalAppShell();
  const zh = useI18n().language === 'zh';
  const { state, mode, dispatchId } = entry;
  const entries = ctx?.entries ?? [];
  const canSwitch = entries.length >= 2;
  const canAddToCanvas = Boolean(
    entry.workspaceId && entry.workspaceId !== GLOBAL_CHAT_STORE_ID,
  );
  const isLivePty =
    mode === 'terminal' &&
    entry.finishedAt === undefined &&
    state !== 'exited' &&
    state !== 'stopped';
  const hasSiblingAttention = useMemo(
    () => entries.some((item) => item.dispatchId !== dispatchId && item.state === 'needs_attention'),
    [dispatchId, entries],
  );
  const switcherEntries = useMemo(
    () =>
      [...entries].sort(
        (a, b) =>
          getWorkerStateRank(a.state) - getWorkerStateRank(b.state) ||
          (a.startedAt ?? 0) - (b.startedAt ?? 0),
      ),
    [entries],
  );
  if (!ctx) return null;
  const { closeWorkerDetail: close, refreshWorker: refresh } = ctx;
  const handleAddToCanvas = () => {
    if (!entry.workspaceId) return;
    onMenuChange(null);
    const result = requestAddCanvasWorker({
      workspaceId: entry.workspaceId,
      title: entry.title,
      agentType: entry.agentType,
      ptySessionId: entry.ptySessionId,
      cwd: entry.cwd,
      cliSessionId: entry.cliSessionId,
      codexSessionId: entry.codexSessionId,
      promptPreview: entry.promptPreview,
      live: isLivePty,
    });
    if (result.outcome === 'added') {
      shell?.notify({
        tone: 'success',
        title: zh ? '已添加到画布' : 'Added to canvas',
        autoCloseMs: 2200,
      });
    } else if (result.outcome === 'located') {
      shell?.notify({
        tone: 'info',
        title: zh ? '画布中已有该节点，已为你定位' : 'Already on canvas — selected',
        autoCloseMs: 2200,
      });
    } else {
      shell?.notify({
        tone: 'error',
        title: zh ? '请先打开对应工作区画布' : 'Open the workspace canvas first',
      });
    }
  };
  const status =
    entry.interactive && state === 'running'
      ? zh
        ? '终端在线'
        : 'Terminal live'
      : getWorkerStatusLabel(state, zh, 0);
  const modeLabel =
    mode === 'terminal'
      ? 'PTY'
      : mode === 'structured'
        ? zh
          ? '结构化'
          : 'Structured'
        : zh
          ? '模式未知'
          : 'Unknown mode';
  const agentShortName = entry.agentType === 'agy' ? 'Antigravity' : entry.agentLabel;
  const showStatusStrip =
    entry.syncState === 'reconnecting' ||
    entry.syncState === 'offline' ||
    entry.controlOwner === 'user';
  return (
    <>
      <header>
        {!inline && (
          <Button variant="icon" aria-label={zh ? '返回主对话' : 'Back to chat'} onClick={close}>
            <ChevronRightIcon size={18} className="h5-worker-back" />
          </Button>
        )}
        {canSwitch ? (
          <Button
            className="h5-worker-title h5-worker-title--switchable"
            variant="icon"
            id={titleId}
            aria-label={`${entry.agentLabel} · ${status} · ${entry.title}`}
            aria-haspopup="menu"
            aria-expanded={menu === 'switcher'}
            onClick={() => {
              onDismissConfirm();
              onMenuChange(menu === 'switcher' ? null : 'switcher');
            }}
          >
            <AgentIcon id={entry.agentType} size={18} />
            <span>{agentShortName}</span>
            <i className="h5-worker-state" data-state={state} aria-hidden="true" />
            <span className="h5-worker-switcher-caret" aria-hidden="true">
              <span>▾</span>
              {hasSiblingAttention && (
                <i className="h5-worker-switcher-alert" data-testid="worker-sibling-attention" />
              )}
            </span>
            {desktop && <span className="worker-desktop-task">{entry.title}</span>}
          </Button>
        ) : (
          <div className="h5-worker-title" id={titleId}>
            <AgentIcon id={entry.agentType} size={18} />
            <span>{agentShortName}</span>
            <i className="h5-worker-state" data-state={state} aria-hidden="true" />
            {desktop && <span className="worker-desktop-task">{entry.title}</span>}
          </div>
        )}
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
            onChange={(nextView) => {
              onMenuChange(null);
              selectView(nextView);
            }}
          />
        </nav>
        {desktop && <span className="worker-desktop-status">{status}</span>}
        {desktop && canAddToCanvas && (
          <Button
            variant="icon"
            className="worker-desktop-add-canvas"
            aria-label={zh ? '添加到画布' : 'Add to canvas'}
            title={zh ? '添加到画布' : 'Add to canvas'}
            onClick={handleAddToCanvas}
          >
            <WorkspaceIcon size={15} />
          </Button>
        )}
        <Button
          variant="icon"
          aria-label={zh ? '任务信息与操作' : 'Worker information and actions'}
          aria-expanded={menu === 'options'}
          onClick={() => {
            onDismissConfirm();
            onMenuChange(menu === 'options' ? null : 'options');
          }}
        >
          <MoreIcon size={19} />
        </Button>
      </header>
      {!desktop && entry.title && (
        <div className="h5-worker-subrow" title={entry.title}>
          {entry.title}
        </div>
      )}
      {menu === 'switcher' && canSwitch && (
        <div
          className="h5-worker-switcher"
          role="menu"
          aria-label={zh ? '切换 Worker' : 'Switch Worker'}
        >
          {switcherEntries.map((item) => {
            const current = item.dispatchId === dispatchId;
            return (
              <button
                key={item.dispatchId}
                type="button"
                role="menuitem"
                className={`h5-worker-switcher__item${current ? ' is-current' : ''}`}
                aria-current={current ? 'true' : undefined}
                onClick={() => {
                  onMenuChange(null);
                  ctx.openWorkerDetail(item.dispatchId);
                }}
              >
                <AgentIcon id={item.agentType} size={15} />
                <span className="h5-worker-switcher__agent">
                  {item.agentType === 'agy' ? 'Antigravity' : item.agentLabel}
                </span>
                <span className="h5-worker-switcher__title">{item.title}</span>
                <i className="h5-worker-state" data-state={item.state} aria-hidden="true" />
              </button>
            );
          })}
        </div>
      )}
      {desktop && menu === 'options' && (
        <div
          className="h5-worker-options-backdrop"
          aria-hidden="true"
          onClick={() => onMenuChange(null)}
        />
      )}
      <div className="h5-worker-options" hidden={menu !== 'options'}>
        <div className="h5-worker-options__meta">
          <strong className="h5-worker-options__title">{entry.title}</strong>
          <div className="h5-worker-options__sub">
            <AgentIcon id={entry.agentType} size={13} />
            <span>{entry.agentLabel}</span>
            <span className="h5-worker-options__dot" aria-hidden="true">·</span>
            <span>{status}</span>
          </div>
          <small className="h5-worker-options__id">
            {dispatchId} · {modeLabel}
          </small>
        </div>
        <div className="h5-worker-options__actions">
          <Button
            className="h5-worker-options__item"
            onClick={() => {
              onMenuChange(null);
              void refresh(dispatchId);
            }}
          >
            <RefreshIcon size={14} />
            <span>{zh ? '刷新' : 'Refresh'}</span>
          </Button>
          <Button
            className="h5-worker-options__item"
            onClick={() => {
              onMenuChange(null);
              close();
              ctx.locateWorker(dispatchId);
            }}
          >
            <ListLinesIcon size={14} />
            <span>{zh ? '定位原消息' : 'Locate'}</span>
          </Button>
          {canAddToCanvas && (
            <Button className="h5-worker-options__item" onClick={handleAddToCanvas}>
              <WorkspaceIcon size={14} />
              <span>{zh ? '添加到画布' : 'Add to canvas'}</span>
            </Button>
          )}
        </div>
        <div ref={onActionsHost} hidden={view === 'chat'} className="h5-terminal-actions" />
        {entry.logLines?.length ? (
          <details className="h5-worker-options__log">
            <summary>{zh ? '最近输出（只读）' : 'Recent output (read only)'}</summary>
            <pre>{entry.logLines.join('\n')}</pre>
          </details>
        ) : null}
        <div className="h5-worker-options__danger">
          <Button
            variant="danger"
            className="h5-worker-options__item h5-worker-options__item--danger"
            disabled={!canStop}
            onClick={() => {
              onMenuChange(null);
              onStop();
            }}
          >
            <span>{zh ? '停止' : 'Stop'}</span>
          </Button>
        </div>
      </div>
      {entry.stopStatus && <div role="status">{getWorkerStopNotice(entry.stopStatus, zh)}</div>}
      {showStatusStrip && (
        <div className="h5-worker-status-strip">
          {entry.syncState === 'reconnecting' && (
            <div className="h5-worker-status-strip__row is-sync" role="status">
              <span>
                {zh
                  ? '连接中断 · 展示最近有效快照 · 正在重连…'
                  : 'Connection interrupted · Showing last valid snapshot · Reconnecting…'}
              </span>
            </div>
          )}
          {entry.syncState === 'offline' && (
            <div className="h5-worker-status-strip__row is-offline" role="status">
              <span>
                {zh ? '已离线 · 展示最近有效快照' : 'Offline · Showing last valid snapshot'}
              </span>
              <Button
                variant="secondary"
                size="xs"
                className="h5-worker-status-strip__retry"
                onClick={() => void refresh(dispatchId)}
              >
                {zh ? '重试' : 'Retry'}
              </Button>
            </div>
          )}
          {entry.controlOwner === 'user' && (
            <div className="h5-worker-status-strip__row is-owner">
              <span>
                {zh
                  ? '你已接管 · 主对话静默 · 主对话 @Worker 可恢复托管'
                  : 'Taken over by you · Main chat quiet · @mention in chat to resume'}
              </span>
            </div>
          )}
        </div>
      )}
    </>
  );
}
