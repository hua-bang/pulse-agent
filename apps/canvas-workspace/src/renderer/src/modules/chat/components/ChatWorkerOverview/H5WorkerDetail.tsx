import './H5WorkerDetail.css';
import { Suspense, useEffect, useId, useRef, useState } from 'react';
import { verifyWorkerIdentity } from './useWorkerMonitor';
import { H5WorkerHeader } from './H5WorkerHeader';
import { Button, Modal, TextField } from '../../../../components/ui';
import { useI18n } from '../../../../i18n';
import { canControlWorker, hasWorkerViews, useWorkerLayout } from './useWorkerLayout';
import './desktopWorker.css';
import { useDockWorkerTerminal } from '../../../../shared/dockPort';
import { isWebWorkerPty, type WorkerTerminalTarget } from '../../../../shared/workerTerminalEvents';
import { useChatWorkerOverview, type WorkerOverviewEntry } from './context';
import { H5WorkerChat, type LocalFollowUp } from './H5WorkerChat';
import { WORKER_ACTIVE_STATES } from './workerStatusFormat';

export type WorkerDraft = {
  text: string;
  sent?: LocalFollowUp[];
  afterStep?: string;
  delivery?: 'pending' | 'accepted' | 'unknown' | 'failed';
};

interface Props {
  entry: WorkerOverviewEntry;
  draft?: WorkerDraft;
  update: (next: WorkerDraft) => void;
}

/** The transcript here is the host's task record. Only an explicit action opens xterm. */
export function H5WorkerDetail({ entry, draft = { text: '' }, update }: Props) {
  const ctx = useChatWorkerOverview();
  const zh = useI18n().language === 'zh';
  const { dispatchId, ptySessionId, mode, workspaceId } = entry;
  const state =
    entry.state === 'unavailable' &&
    entry.finishedAt === undefined &&
    (Boolean(entry.sessionId) || entry.ptySessionId.startsWith('worker:'))
      ? 'running'
      : entry.state;
  const visibleEntry = state === entry.state ? entry : { ...entry, state };
  const titleId = useId();
  const Terminal = useDockWorkerTerminal();
  const [actionsHost, setActionsHost] = useState<HTMLDivElement | null>(null);
  const [target, setTarget] = useState<WorkerTerminalTarget>();
  const desktop = useWorkerLayout() !== 'agent';
  const [view, setView] = useState('chat');
  const terminal = view === 'terminal';
  const split = desktop && view === 'split';
  const intent = useRef(false);
  const [confirm, setConfirm] = useState<'stop' | 'takeover' | null>(null);
  const [notice, setNotice] = useState('');
  const [opening, setOpening] = useState(false);
  const mounted = useRef(false);
  // Keep reading position if the user scrolled up; otherwise follow new replies.
  const activityScroll = useRef(Number.MAX_SAFE_INTEGER);

  const close = ctx?.closeWorkerDetail;
  const refresh = ctx?.refreshWorker;
  const active = WORKER_ACTIVE_STATES.has(state);
  const live =
    mode === 'terminal' &&
    entry.finishedAt === undefined &&
    state !== 'exited' &&
    state !== 'stopped';
  const known = Boolean(
    (entry.sessionId || entry.ptySessionId.startsWith('worker:')) &&
      (mode || entry.ptySessionId.startsWith('worker:')) &&
      state !== 'unknown' &&
      state !== 'unavailable',
  );
  const bound = Boolean(entry.agentType === 'codex' ? entry.codexSessionId : entry.cliSessionId);
  const writable = canControlWorker() && isWebWorkerPty(window.canvasWorkspace?.pty);
  const canSend = writable && known && (live || (mode === 'structured' && (active || bound)));
  const canTakeOver = writable && known && mode === 'structured' && bound;
  const pending = draft.delivery === 'pending';
  const review = draft.delivery === 'accepted' || draft.delivery === 'unknown';
  useEffect(() => {
    mounted.current = true;
    if (desktop)
      return () => {
        mounted.current = false;
      };
    document.documentElement.dataset.pulseH5WorkerSheet = 'true';
    const syncTab = () => {
      if (!hasWorkerViews()) close?.();
    };
    window.addEventListener('pulse-h5-tab-change', syncTab);
    return () => {
      mounted.current = false;
      delete document.documentElement.dataset.pulseH5WorkerSheet;
      window.removeEventListener('pulse-h5-tab-change', syncTab);
    };
  }, [close, desktop]);

  useEffect(() => {
    setConfirm(null);
  }, [mode, state, entry.startedAt, entry.cliSessionId, entry.codexSessionId]);

  async function submit(text: string, enter = true) {
    if (!ctx || !canSend || !text || pending || review || opening) return;
    update({ ...draft, text, delivery: 'pending' });
    try {
      await ctx.sendWorkerInput(dispatchId, text, enter);
      const previous = draft.sent?.at(-1);
      const afterStep = entry.steps?.at(-1)?.id;
      const repeated =
        previous &&
        previous.afterStep === afterStep &&
        previous.previousResult === entry.finalResult;
      const sent = [
        ...(draft.sent ?? []),
        {
          text: enter ? text : 'Enter',
          previousResult: repeated ? undefined : entry.finalResult,
          afterStep,
        },
      ].slice(-20);
      activityScroll.current = Number.MAX_SAFE_INTEGER;
      update({ text, sent: entry.interactive ? undefined : sent, afterStep, delivery: 'accepted' });
    } catch (error) {
      void refresh?.(dispatchId);
      update({
        ...draft,
        text,
        delivery: error instanceof Error && error.message === 'unknown' ? 'unknown' : 'failed',
      });
    }
  }

  async function stopWorker() {
    setConfirm(null);
    setNotice('');
    setOpening(true);
    try {
      if (!(await verifyWorkerIdentity(entry))) throw new Error('Worker changed');
      if (mounted.current) ctx?.stopWorker(dispatchId);
    } catch {
      setNotice(
        zh ? '状态已变化或无法核对，未发送停止请求。' : 'Could not verify this run. Stop not sent.',
      );
      void refresh?.(dispatchId);
    } finally {
      if (mounted.current) setOpening(false);
    }
  }

  function selectView(view: string) {
    intent.current = view !== 'chat';
    setView(view);
    setConfirm(null);
    setNotice('');
    if (view !== 'terminal') void refresh?.(dispatchId);
    if (intent.current && !target && live && Terminal) void openTerminal();
  }

  async function openTerminal() {
    const channel = window.canvasWorkspace?.pty;
    if (!isWebWorkerPty(channel) || !writable || opening || !known || (!live && !canTakeOver))
      return;
    if (!live && confirm !== 'takeover') {
      setConfirm('takeover');
      return;
    }
    setOpening(true);
    setConfirm(null);
    setNotice('');
    try {
      if (!(await verifyWorkerIdentity(entry))) throw new Error('Worker changed');
      if (!mounted.current || !intent.current || !hasWorkerViews()) return;
      setTarget({
        dispatchId,
        ptySessionId,
        workspaceId,
        title: entry.title,
        agentType: entry.agentType,
        cwd: entry.cwd,
        cliSessionId: entry.cliSessionId,
        subscribe: live
          ? (id, onData, onExit) =>
              channel.subscribe(id, onData, (code) => {
                onExit(code);
                if (mounted.current) void refresh?.(dispatchId);
              })
          : undefined,
      });
      if (!live)
        setNotice(
          zh ? '已请求接管，请在终端核对会话。' : 'Takeover requested. Check the terminal session.',
        );
    } catch {
      setNotice(
        zh
          ? '无法确认终端或任务已变化，请刷新。'
          : 'Terminal unavailable or task changed. Refresh to check.',
      );
      void refresh?.(dispatchId);
    } finally {
      if (mounted.current) setOpening(false);
    }
  }

  const cursor = entry.steps?.findIndex((step) => step.id === draft.afterStep) ?? -1;
  const recent = entry.steps?.slice(cursor + 1) ?? [];
  // Provider hooks can update the dialogue while the terminal has focus.
  useEffect(() => {
    if (!desktop || !target || !live) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh?.(dispatchId);
    }, 900);
    return () => window.clearInterval(timer);
  }, [desktop, target, live, dispatchId, refresh]);

  const submittedAt = recent.findIndex(
    (step) => step.speaker === 'user' && step.detail === draft.text,
  );
  const reportedReply =
    entry.interactive &&
    (!draft.afterStep || cursor >= 0) &&
    submittedAt >= 0 &&
    recent.slice(submittedAt + 1).some((step) => step.speaker === 'assistant');
  const terminalExited = mode === 'terminal' && !live;
  const delivery = {
    pending: zh ? '正在提交…' : 'Submitting…',
    accepted: zh
      ? '主机已接收，执行未确认。请核对对话或终端。'
      : 'Host received input. Check the log or terminal for execution.',
    failed:
      !canSend && terminalExited
        ? zh
          ? '终端进程已结束，无法继续发送，已保留原文。'
          : 'Terminal process has exited. Cannot send; draft retained.'
        : zh
          ? '未能发送，已保留原文。请刷新核对。'
          : 'Could not send. Draft retained. Refresh to check.',
    unknown: zh
      ? '提交未确认，已保留原文。请先核对，勿重复发送。'
      : 'Delivery unknown. Check before sending again.',
  };
  const blocked = entry.deniedActions?.length;
  const canContinue = draft.delivery === 'accepted' && reportedReply;
  const inputValue = canContinue ? '' : draft.text;

  if (!close) return null;
  return (
    <Modal
      open
      labelledBy={titleId}
      onClose={close}
      className={desktop ? 'desktop-worker-modal' : 'h5-worker-modal'}
      ignoreEscape={(event) =>
        event.target instanceof Element &&
        Boolean(event.target.closest('.h5-worker-terminal .xterm'))
      }
    >
      <section className="h5-worker" data-view={view} data-worker-detail-id={dispatchId}>
        <H5WorkerHeader
          entry={visibleEntry}
          titleId={titleId}
          onActionsHost={setActionsHost}
          desktop={desktop}
          view={view}
          selectView={selectView}
          canStop={
            known &&
            writable &&
            (active || live) &&
            !opening &&
            !pending &&
            entry.stopStatus !== 'pending'
          }
          onStop={() => setConfirm('stop')}
          onDismissConfirm={() => setConfirm(null)}
        />
        <div className="worker-panes">
          <div
            hidden={terminal}
            className="h5-worker-scroll"
            ref={(node) => {
              if (node && !terminal) node.scrollTop = activityScroll.current;
            }}
            onScroll={(event) => {
              if (terminal) return;
              const { scrollHeight, clientHeight, scrollTop } = event.currentTarget;
              activityScroll.current =
                scrollHeight - clientHeight - scrollTop < 20 ? Number.MAX_SAFE_INTEGER : scrollTop;
            }}
          >
            <H5WorkerChat entry={visibleEntry} sent={draft.sent ?? []} zh={zh} />
          </div>
          <div hidden={!terminal && !split} className="h5-worker-terminal">
            {target && Terminal ? (
              <Suspense fallback={<p>{zh ? '加载终端…' : 'Loading terminal…'}</p>}>
                <Terminal
                  embedded
                  desktop={desktop}
                  visible={terminal || split}
                  actionsHost={actionsHost}
                  target={target}
                  onClose={() => {
                    setTarget(undefined);
                    selectView('chat');
                  }}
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
                {Terminal && known && writable && !opening && !confirm && (live || canTakeOver) && (
                  <Button
                    variant="secondary"
                    disabled={pending}
                    onClick={() => void openTerminal()}
                  >
                    {live
                      ? zh
                        ? '连接现有终端'
                        : 'Attach terminal'
                      : zh
                        ? '接管到终端…'
                        : 'Take over…'}
                  </Button>
                )}
              </div>
            )}
          </div>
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
                  <Button variant="secondary" onClick={() => setConfirm(null)}>
                    {zh ? '取消' : 'Cancel'}
                  </Button>
                  <Button
                    variant="danger"
                    onClick={() => {
                      if (confirm === 'takeover') void openTerminal();
                      else void stopWorker();
                    }}
                  >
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
                  {!writable ? (
                    <small>{zh ? '只读' : 'Read only'}</small>
                  ) : !known ? (
                    <small>{zh ? '无法确认 Worker 状态' : 'Worker status unavailable'}</small>
                  ) : mode === 'structured' && !bound && active ? (
                    <small>{zh ? '等待会话绑定' : 'Waiting for session binding'}</small>
                  ) : null}
                  {draft.delivery && !canContinue && (
                    <div role="status">{delivery[draft.delivery]}</div>
                  )}
                  {canSend && !blocked && state === 'needs_attention' && !review && live && (
                    <div className="h5-worker-row">
                      {['y', 'n', 'Enter'].map((key) => (
                        <Button
                          key={key}
                          variant="secondary"
                          disabled={pending || opening || Boolean(draft.text)}
                          onClick={() => void submit(key === 'Enter' ? '\r' : key, key !== 'Enter')}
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
                        if (canSend && (!review || canContinue)) void submit(inputValue.trim());
                      }}
                    >
                      <TextField
                        aria-label={zh ? '追问此 Worker' : 'Worker follow-up'}
                        enterKeyHint="send"
                        value={inputValue}
                        readOnly={pending || (review && !canContinue)}
                        placeholder={zh ? `追问 ${entry.agentLabel}…` : `Ask ${entry.agentLabel}…`}
                        onChange={(event) => update({ text: event.target.value, sent: draft.sent })}
                      />
                      {(review && !canContinue) || (draft.delivery === 'failed' && !canSend) ? (
                        <Button
                          variant="secondary"
                          onClick={() => update({ text: '', sent: draft.sent })}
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
        </div>
      </section>
    </Modal>
  );
}
