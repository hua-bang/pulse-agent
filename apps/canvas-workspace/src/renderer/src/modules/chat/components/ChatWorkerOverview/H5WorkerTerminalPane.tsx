import { Suspense, type ComponentType } from 'react';
import { Button } from '../../../../components/ui';
import type { WorkerTerminalProps } from '../../../../shared/dockPort';
import type { WorkerTerminalTarget } from '../../../../shared/workerTerminalEvents';
import type { WorkerOverviewEntry } from './context';

interface Props {
  entry: WorkerOverviewEntry;
  Terminal?: ComponentType<WorkerTerminalProps> | null;
  target?: WorkerTerminalTarget;
  actionsHost: HTMLElement | null;
  zh: boolean;
  desktop: boolean;
  hidden: boolean;
  visible: boolean;
  opening: boolean;
  writable: boolean;
  known: boolean;
  live: boolean;
  bound: boolean;
  canTakeOver: boolean;
  pending: boolean;
  confirmTakeover: boolean;
  hasOtherConfirm: boolean;
  onOpenTerminal: () => void;
  onCancelTakeover: () => void;
  onSessionExit: () => void;
  onCloseTerminal: () => void;
}

export function H5WorkerTerminalPane({
  entry,
  Terminal,
  target,
  actionsHost,
  zh,
  desktop,
  hidden,
  visible,
  opening,
  writable,
  known,
  live,
  bound,
  canTakeOver,
  pending,
  confirmTakeover,
  hasOtherConfirm,
  onOpenTerminal,
  onCancelTakeover,
  onSessionExit,
  onCloseTerminal,
}: Props) {
  const { dispatchId, mode } = entry;
  return (
    <div hidden={hidden} className="h5-worker-terminal">
      {target && Terminal ? (
        <Suspense fallback={<p>{zh ? '加载终端…' : 'Loading terminal…'}</p>}>
          <Terminal
            embedded
            desktop={desktop}
            visible={visible}
            actionsHost={actionsHost}
            target={target}
            onSessionExit={onSessionExit}
            onClose={onCloseTerminal}
          />
        </Suspense>
      ) : (
        <div className="h5-worker-scroll">
          <strong>
            {entry.agentLabel} · {dispatchId}
          </strong>
          <p>
            {opening
              ? zh
                ? '正在核对终端…'
                : 'Checking terminal…'
              : !writable
                ? zh
                  ? '只读'
                  : 'Read only'
                : !known || !Terminal
                  ? zh
                    ? '无法确认终端，请刷新后重试。'
                    : 'Terminal unavailable. Refresh to check.'
                  : mode === 'structured'
                    ? zh
                      ? '当前为结构化执行，没有交互终端。查看此页不会中断任务。'
                      : 'Structured execution has no live terminal. Viewing this page will not interrupt it.'
                    : live
                      ? zh
                        ? '等待连接现有终端。'
                        : 'Waiting for the existing terminal.'
                      : zh
                        ? '终端已结束，无法连接原进程。'
                        : 'The original terminal has exited.'}
          </p>
          {entry.error && <p role="alert">{entry.error}</p>}
          {mode === 'structured' && !bound && (
            <small>{zh ? '等待会话绑定' : 'Waiting for session binding'}</small>
          )}
          {confirmTakeover ? (
            <div className="h5-worker-takeover-confirm" role="region">
              <p>
                {zh
                  ? '接管会停止结构化执行，待发追问可能丢失。终端恢复可能失败。'
                  : 'Takeover stops structured execution. Queued input may be lost and resume can fail.'}
              </p>
              <div className="h5-worker-row">
                <Button variant="secondary" onClick={onCancelTakeover}>
                  {zh ? '取消' : 'Cancel'}
                </Button>
                <Button variant="danger" onClick={onOpenTerminal}>
                  {zh ? '确认接管' : 'Take over'}
                </Button>
              </div>
            </div>
          ) : (
            Terminal &&
            known &&
            writable &&
            !opening &&
            !hasOtherConfirm &&
            (live || canTakeOver) && (
              <Button variant="secondary" disabled={pending} onClick={onOpenTerminal}>
                {live
                  ? zh
                    ? '连接现有终端'
                    : 'Attach terminal'
                  : zh
                    ? '接管到终端…'
                    : 'Take over…'}
              </Button>
            )
          )}
        </div>
      )}
    </div>
  );
}
