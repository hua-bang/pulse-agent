import { Button, TextField } from '../../../../components/ui';
import type { WorkerOverviewEntry } from './context';
import type { WorkerDraft } from './H5WorkerDetail';

interface Props {
  entry: WorkerOverviewEntry;
  draft: WorkerDraft;
  zh: boolean;
  desktop: boolean;
  terminal: boolean;
  active: boolean;
  live: boolean;
  known: boolean;
  bound: boolean;
  writable: boolean;
  canSend: boolean;
  pending: boolean;
  review: boolean;
  canContinue: boolean;
  opening: boolean;
  approving: boolean;
  blocked: boolean;
  notice: string;
  confirm: 'stop' | 'takeover' | null;
  deliveryText?: string;
  inputValue: string;
  onCancelConfirm: () => void;
  onConfirmAction: () => void;
  onApprove: (key: string) => void;
  onSubmit: (text: string) => void;
  onUpdateDraft: (next: WorkerDraft) => void;
}

export function H5WorkerFooter({
  entry,
  draft,
  zh,
  desktop,
  terminal,
  active,
  live,
  known,
  bound,
  writable,
  canSend,
  pending,
  review,
  canContinue,
  opening,
  approving,
  blocked,
  notice,
  confirm,
  deliveryText,
  inputValue,
  onCancelConfirm,
  onConfirmAction,
  onApprove,
  onSubmit,
  onUpdateDraft,
}: Props) {
  const { mode, state } = entry;
  return (
    <footer hidden={terminal && !notice && !confirm}>
      {notice && <div role="status">{notice}</div>}
      {confirm ? (
        <>
          <p>
            {confirm === 'stop'
              ? zh
                ? '停止此 Worker？正在进行的工作会中断。'
                : 'Stop this Worker and interrupt its work?'
              : zh
                ? '接管会停止结构化执行，待发追问可能丢失。终端恢复可能失败。'
                : 'Takeover stops structured execution. Queued input may be lost and resume can fail.'}
          </p>
          <div className="h5-worker-row">
            <Button variant="secondary" onClick={onCancelConfirm}>
              {zh ? '取消' : 'Cancel'}
            </Button>
            <Button variant="danger" onClick={onConfirmAction}>
              {confirm === 'stop'
                ? zh
                  ? '确认停止'
                  : 'Stop Worker'
                : zh
                  ? '确认接管'
                  : 'Take over'}
            </Button>
          </div>
        </>
      ) : (
        (!terminal || (desktop && !notice)) && (
          <>
            {entry.syncState === 'reconnecting' && (
              <div role="status">
                {zh
                  ? '连接中断，当前展示最近有效快照，正在自动重连…'
                  : 'Connection interrupted. Showing last valid snapshot while reconnecting…'}
              </div>
            )}
            {entry.controlOwner === 'user' && (
              <small>
                {zh
                  ? '你已接管 · 主对话静默（主对话 @ 此 Worker 可自动恢复托管）'
                  : 'Taken over by you · Main chat quiet (@mention in chat to resume auto-relay)'}
              </small>
            )}
            {!writable ? (
              <small>{zh ? '只读' : 'Read only'}</small>
            ) : !known ? (
              <small>{zh ? '无法确认 Worker 状态' : 'Worker status unavailable'}</small>
            ) : mode === 'structured' && !bound && active ? (
              <small>{zh ? '等待会话绑定' : 'Waiting for session binding'}</small>
            ) : null}
            {deliveryText && <div role="status">{deliveryText}</div>}
            {canSend && !blocked && state === 'needs_attention' && live && (
              <div className="h5-worker-row">
                {['y', 'n', 'Enter'].map((key) => (
                  <Button
                    key={key}
                    variant="secondary"
                    disabled={approving || opening}
                    onClick={() => onApprove(key)}
                  >
                    {key}
                  </Button>
                ))}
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
