import './H5WorkerDetail.css';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { verifyWorkerIdentity } from './useWorkerMonitor';
import { H5WorkerHeader, type WorkerHeaderMenu } from './H5WorkerHeader';
import { Modal } from '../../../../components/ui';
import { useI18n } from '../../../../i18n';
import { canControlWorker, hasWorkerViews, useWorkerLayout } from './useWorkerLayout';
import './desktopWorker.css';
import { useDockWorkerTerminal } from '../../../../shared/dockPort';
import { isWebWorkerPty, type WorkerTerminalTarget } from '../../../../shared/workerTerminalEvents';
import { useChatWorkerOverview, type WorkerOverviewEntry } from './context';
import { H5WorkerChat, type LocalFollowUp } from './H5WorkerChat';
import { H5WorkerFooter } from './H5WorkerFooter';
import { H5WorkerTerminalPane } from './H5WorkerTerminalPane';
import { WORKER_ACTIVE_STATES } from './workerStatusFormat';

export type WorkerDraft = {
  text: string;
  sent?: LocalFollowUp[];
  afterStep?: string;
  sentAfterStepSeq?: number;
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
  const { dispatchId, ptySessionId, mode, workspaceId, state } = entry;
  const titleId = useId();
  const Terminal = useDockWorkerTerminal();
  const [actionsHost, setActionsHost] = useState<HTMLDivElement | null>(null);
  const [target, setTarget] = useState<WorkerTerminalTarget>();
  const desktop = useWorkerLayout() !== 'agent';
  const [view, setView] = useState('chat');
  const [menu, setMenu] = useState<WorkerHeaderMenu>(null);
  const terminal = view === 'terminal';
  const split = desktop && view === 'split';
  const intent = useRef(false);
  const viewRef = useRef(view);
  viewRef.current = view;
  const menuRef = useRef(menu);
  menuRef.current = menu;
  const [confirm, setConfirm] = useState<'stop' | 'takeover' | null>(null);
  const [notice, setNotice] = useState('');
  const [opening, setOpening] = useState(false);
  const [approving, setApproving] = useState(false);
  const mounted = useRef(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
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
    window.dispatchEvent(new CustomEvent('pulse-h5-worker-layer', { detail: { layer: 'detail' } }));
    const syncTab = () => {
      if (!hasWorkerViews()) close?.();
    };
    const onWorkerBack = () => {
      if (menuRef.current) {
        setMenu(null);
        window.dispatchEvent(
          new CustomEvent('pulse-h5-worker-layer', {
            detail: { layer: viewRef.current === 'terminal' ? 'terminal' : 'detail' },
          }),
        );
        return;
      }
      if (viewRef.current === 'terminal') setView('chat');
      else close?.();
    };
    window.addEventListener('pulse-h5-tab-change', syncTab);
    window.addEventListener('pulse-h5-worker-back', onWorkerBack);
    return () => {
      mounted.current = false;
      delete document.documentElement.dataset.pulseH5WorkerSheet;
      window.removeEventListener('pulse-h5-tab-change', syncTab);
      window.removeEventListener('pulse-h5-worker-back', onWorkerBack);
      window.dispatchEvent(new CustomEvent('pulse-h5-worker-layer', { detail: { layer: 'closed' } }));
    };
  }, [close, desktop]);

  useEffect(() => {
    setConfirm(null);
  }, [mode, state, entry.startedAt, entry.cliSessionId, entry.codexSessionId]);

  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (node && !terminal) {
      node.scrollTop = activityScroll.current;
    }
  }, [terminal, entry.steps, entry.finalResult, entry.summaryLine, draft.sent]);

  useEffect(() => {
    if (!draft.sent?.length) return;
    const remaining = draft.sent.filter((item) => {
      if (entry.steps?.some((step) => step.speaker === 'user' && step.detail === item.text)) {
        return false;
      }
      if (!entry.interactive) {
        const preview = item.text.trim().slice(0, 140);
        const hasFollowUpStep = entry.steps?.some(
          (step) => step.kind === 'followup' && step.detail?.trim() === preview,
        );
        const resultAdvanced =
          Boolean(entry.finalResult) &&
          entry.finalResult !== item.previousResult &&
          typeof entry.stepSeq === 'number' &&
          typeof item.afterStepSeq === 'number' &&
          entry.stepSeq > item.afterStepSeq;
        if (hasFollowUpStep || resultAdvanced) {
          return false;
        }
      }
      return true;
    });
    if (remaining.length !== draft.sent.length) {
      update({ ...draft, sent: remaining.length ? remaining : undefined });
    }
  }, [draft, entry.finalResult, entry.interactive, entry.stepSeq, entry.steps, update]);

  async function sendApproval(key: string) {
    if (!ctx || !canSend || approving || opening) return;
    setApproving(true);
    setNotice('');
    try {
      await ctx.sendWorkerInput(
        dispatchId,
        key === 'Enter' ? '\r' : key,
        key !== 'Enter',
        'approval',
      );
    } catch {
      setNotice(
        zh ? '权限操作未能发送，请刷新后重试。' : 'Could not send approval. Refresh to check.',
      );
      void refresh?.(dispatchId);
    } finally {
      if (mounted.current) setApproving(false);
    }
  }

  async function submit(text: string, enter = true) {
    if (!ctx || !canSend || !text || pending || review || opening) return;
    update({ ...draft, text, delivery: 'pending' });
    try {
      await ctx.sendWorkerInput(dispatchId, text, enter, 'followup');
      const previous = draft.sent?.at(-1);
      const afterStep = entry.steps?.at(-1)?.id;
      const sentAfterStepSeq = entry.stepSeq ?? entry.steps?.length ?? 0;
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
          afterStepSeq: sentAfterStepSeq,
        },
      ].slice(-20);
      activityScroll.current = Number.MAX_SAFE_INTEGER;
      update({
        text,
        sent: entry.interactive ? undefined : sent,
        afterStep,
        sentAfterStepSeq,
        delivery: 'accepted',
      });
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

  function selectView(nextView: string) {
    intent.current = nextView !== 'chat';
    setView(nextView);
    setMenu(null);
    setConfirm(null);
    setNotice('');
    if (!desktop) {
      window.dispatchEvent(
        new CustomEvent('pulse-h5-worker-layer', {
          detail: { layer: nextView === 'terminal' ? 'terminal' : 'detail' },
        }),
      );
    }
    if (nextView !== 'terminal') void refresh?.(dispatchId);
    if (intent.current && !target && live && Terminal) void openTerminal();
  }

  function takeOverFromBlocked() {
    const nextView = desktop ? 'split' : 'terminal';
    selectView(nextView);
    if (!live && canTakeOver) {
      setConfirm('takeover');
    }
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
        codexSessionId: entry.codexSessionId,
        attachMode: live ? 'attach' : 'spawn',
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
  const stepSeqAdvanced =
    typeof entry.stepSeq === 'number' &&
    typeof draft.sentAfterStepSeq === 'number' &&
    entry.stepSeq > draft.sentAfterStepSeq;
  const reportedReply = entry.interactive
    ? ((!draft.afterStep || cursor >= 0) &&
        submittedAt >= 0 &&
        recent.slice(submittedAt + 1).some((step) => step.speaker === 'assistant')) ||
      (Boolean(draft.afterStep) && cursor < 0 && stepSeqAdvanced)
    : stepSeqAdvanced;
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
  const blocked = Boolean(entry.deniedActions?.length);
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
          entry={entry}
          titleId={titleId}
          onActionsHost={setActionsHost}
          desktop={desktop}
          view={view}
          menu={menu}
          onMenuChange={setMenu}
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
            ref={scrollRef}
            onScroll={(event) => {
              if (terminal) return;
              const { scrollHeight, clientHeight, scrollTop } = event.currentTarget;
              activityScroll.current =
                scrollHeight - clientHeight - scrollTop < 20 ? Number.MAX_SAFE_INTEGER : scrollTop;
            }}
          >
            <H5WorkerChat entry={entry} sent={draft.sent ?? []} zh={zh} />
          </div>
          <H5WorkerTerminalPane
            entry={entry}
            Terminal={Terminal}
            target={target}
            actionsHost={actionsHost}
            zh={zh}
            desktop={desktop}
            hidden={!terminal && !split}
            visible={terminal || split}
            opening={opening}
            writable={writable}
            known={known}
            live={live}
            bound={bound}
            canTakeOver={canTakeOver}
            pending={pending}
            confirmTakeover={confirm === 'takeover'}
            hasOtherConfirm={Boolean(confirm)}
            onOpenTerminal={() => void openTerminal()}
            onCancelTakeover={() => setConfirm(null)}
            onSessionExit={() => {
              if (mounted.current) void refresh?.(dispatchId);
            }}
            onCloseTerminal={() => {
              setTarget(undefined);
              selectView('chat');
            }}
          />
          <H5WorkerFooter
            entry={entry}
            draft={draft}
            zh={zh}
            desktop={desktop}
            terminal={terminal}
            split={split}
            active={active}
            live={live}
            known={known}
            bound={bound}
            writable={writable}
            canSend={canSend}
            canTakeOver={canTakeOver}
            pending={pending}
            review={review}
            canContinue={Boolean(canContinue)}
            opening={opening}
            approving={approving}
            blocked={blocked}
            notice={notice}
            confirmStop={confirm === 'stop'}
            deliveryText={draft.delivery && !canContinue ? delivery[draft.delivery] : undefined}
            inputValue={inputValue}
            onCancelConfirm={() => setConfirm(null)}
            onConfirmStop={() => void stopWorker()}
            onApprove={(key) => void sendApproval(key)}
            onOpenTerminalView={() => selectView(desktop ? 'split' : 'terminal')}
            onTakeOverFromBlocked={takeOverFromBlocked}
            onSubmit={(text) => void submit(text)}
            onUpdateDraft={update}
          />
        </div>
      </section>
    </Modal>
  );
}
