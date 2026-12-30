import { Button, TextField } from '../../../../components/ui';
import type { WorkerOverviewEntry } from './context';
import type { WorkerDraft } from './H5WorkerDetail';

interface Props {
  entry: WorkerOverviewEntry;
  draft: WorkerDraft;
  zh: boolean;
  desktop: boolean;
  terminal: boolean;
  split?: boolean;
  active: boolean;
  live: boolean;
  known: boolean;
  bound: boolean;
  writable: boolean;
  canSend: boolean;
  canTakeOver: boolean;
  pending: boolean;
  review: boolean;
  canContinue: boolean;
  opening: boolean;
  approving: boolean;
  blocked: boolean;
  notice: string;
  confirmStop: boolean;
  deliveryText?: string;
  inputValue: string;
  onCancelConfirm: () => void;
  onConfirmStop: () => void;
  onApprove: (key: string) => void;
  onOpenTerminalView: () => void;
  onTakeOverFromBlocked: () => void;
  onSubmit: (text: string) => void;
  onUpdateDraft: (next: WorkerDraft) => void;
}

export function H5WorkerFooter({
  entry,
  draft,
  zh,
  desktop,
  terminal,
  split = false,
  active,
  live,
  known,
  bound,
  writable,
  canSend,
  canTakeOver,
  pending,
  review,
  canContinue,
  opening,
  approving,
  blocked,
  notice,
  confirmStop,
  deliveryText,
  inputValue,
  onCancelConfirm,
  onConfirmStop,
  onApprove,
  onOpenTerminalView,
  onTakeOverFromBlocked,
  onSubmit,
  onUpdateDraft,
}: Props) {
  const { mode, state } = entry;
  const rawContext = (entry.attentionPrompt || entry.summaryLine || '').trim();
  const approvalContext = rawContext.replace(/^[⚠!\s]+/, '').trim();
  return (
    <footer hidden={terminal && !notice && !confirmStop}>
      {notice && <div role="status">{notice}</div>}
      {confirmStop ? (
        <>
          <p>
            {zh
              ? '停止此 Worker？正在进行的工作会中断。'
              : 'Stop this Worker and interrupt its work?'}
          </p>
          <div className="h5-worker-row">
            <Button variant="secondary" onClick={onCancelConfirm}>
              {zh ? '取消' : 'Cancel'}
            </Button>
            <Button variant="danger" onClick={onConfirmStop}>
              {zh ? '确认停止' : 'Stop Worker'}
            </Button>
          </div>
        </>
      ) : (
        (!terminal || (desktop && !notice)) && (
          <>
            {!writable ? (
              <small>{zh ? '只读' : 'Read only'}</small>
            ) : !known ? (
              <small>{zh ? '无法确认 Worker 状态' : 'Worker status unavailable'}</small>
            ) : mode === 'structured' && !bound && active ? (
              <small>{zh ? '等待会话绑定' : 'Waiting for session binding'}</small>
            ) : null}
            {deliveryText && <div role="status">{deliveryText}</div>}
            {blocked && (
              <div className="h5-worker-blocked-bar" role="status">
                <span className="h5-worker-blocked-bar__text">
                  {zh ? '权限受限' : 'Blocked'} · {entry.deniedActions?.join(', ')}
                </span>
                {writable && known && (live || canTakeOver) && (
                  <Button
                    variant="secondary"
                    disabled={opening || pending}
                    onClick={onTakeOverFromBlocked}
                  >
                    {zh ? '在终端接管' : 'Take over in terminal'}
                  </Button>
                )}
              </div>
            )}
            {canSend && !blocked && state === 'needs_attention' && live && (
              <div className="h5-worker-approval" role="region">
                <div className="h5-worker-approval__context">
                  <span className="h5-worker-approval__dot" aria-hidden="true" />
                  <span className="h5-worker-approval__text">
                    {approving
                      ? zh
                        ? '正在发送确认…'
                        : 'Sending approval…'
                      : approvalContext ||
                        (zh ? '等待权限确认' : 'Waiting for permission')}
                  </span>
                </div>
                <div className="h5-worker-approval__actions">
                  <Button
                    variant="primary"
                    className="h5-worker-approval__btn h5-worker-approval__btn--primary"
                    disabled={approving || opening}
                    onClick={() => onApprove('y')}
                  >
                    {zh ? '允许 (y)' : 'Allow (y)'}
                  </Button>
                  <Button
                    variant="secondary"
                    className="h5-worker-approval__btn"
                    disabled={approving || opening}
                    onClick={() => onApprove('n')}
                  >
                    {zh ? '拒绝 (n)' : 'Deny (n)'}
                  </Button>
                  <Button
                    variant="secondary"
                    className="h5-worker-approval__btn"
                    disabled={approving || opening}
                    onClick={() => onApprove('Enter')}
                  >
                    Enter
                  </Button>
                  {!split && (
                    <Button
                      variant="secondary"
                      className="h5-worker-approval__btn h5-worker-approval__btn--ghost"
                      disabled={approving || opening}
                      onClick={onOpenTerminalView}
                    >
                      {zh ? '终端' : 'Terminal'}
                    </Button>
                  )}
                </div>
              </div>
            )}
            {(canSend || draft.text) && !blocked && (
              <form
                className="h5-worker-row h5-worker-composer"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (canSend && (!review || canContinue)) onSubmit(inputValue.trim());
                }}
              >
                <TextField
                  aria-label={zh ? '追问此 Worker' : 'Worker follow-up'}
                  enterKeyHint="send"
                  value={inputValue}
                  readOnly={pending || (review && !canContinue)}
                  placeholder={zh ? `追问 ${entry.agentLabel}…` : `Ask ${entry.agentLabel}…`}
                  onChange={(event) =>
                    onUpdateDraft({ text: event.target.value, sent: draft.sent })
                  }
                />
                {(review && !canContinue) || (draft.delivery === 'failed' && !canSend) ? (
                  <Button
                    variant="secondary"
                    onClick={() => onUpdateDraft({ text: '', sent: draft.sent })}
                  >
                    {review && draft.delivery === 'accepted'
                      ? zh
                        ? '继续追问'
                        : 'New follow-up'
                      : zh
                        ? '清除原文'
                        : 'Clear'}
                  </Button>
                ) : (
                  <Button
                    className={
                      mode === 'structured' && !active ? undefined : 'h5-worker-send'
                    }
                    aria-label={
                      mode === 'structured' && !active
                        ? zh
                          ? '续跑'
                          : 'Resume'
                        : zh
                          ? '发送'
                          : 'Send'
                    }
                    disabled={!canSend || opening || pending || !inputValue.trim()}
                    variant="primary"
                    type="submit"
                  >
                    {mode === 'structured' && !active ? (
                      zh ? (
                        '续跑'
                      ) : (
                        'Resume'
                      )
                    ) : (
                      <svg
                        width="16"
                        height="16"
                        viewBox="0 0 16 16"
                        fill="none"
                        aria-hidden="true"
                      >
                        <path
                          d="M8 13V3m-4 4 4-4 4 4"
                          stroke="currentColor"
                          strokeWidth="1.6"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    )}
                  </Button>
                )}
              </form>
            )}
          </>
        )
      )}
    </footer>
  );
}
