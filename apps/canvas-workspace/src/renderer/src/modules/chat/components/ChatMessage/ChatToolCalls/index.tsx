import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { ChatProcessStep } from '../../../../../../../shared/chat-content-blocks';
import { useI18n } from '../../../../../i18n';
import { SpinnerIcon } from '../../../../../components/icons';
import { Button } from '../../../../../components/ui';
import type { ToolCallStatus } from '../../../../../types';
import { ChatToolCallDetails } from './ChatToolCallDetails';
import { isH5AgentTab } from '../../../../../shared/canvasMotion';
import { DelegationCards, parseWorkerDispatchCard } from './DelegationCards';
import './index.css';

interface ChatToolCallsProps {
  tools: ToolCallStatus[];
  steps?: ChatProcessStep[];
  collapsed: boolean;
  expandedTools: Set<number>;
  showSectionHeader: boolean;
  isStreaming?: boolean;
  liveDetailsOpen?: boolean;
  onToggleSection: () => void;
  onToggleToolExpand: (toolId: number) => void;
  onSessionJump?: (sessionId: string, workspaceId: string, messageIndex?: number) => void;
}

import {
  TOOL_LABEL_SLUGS,
  displayToolStatus,
  formatToolDescription,
  formatToolLabel,
  formatToolSignature,
} from './toolFormatting';
import { parseCodemodeResult } from './codemodeResult';
export { displayToolStatus, formatToolDescription, formatToolLabel } from './toolFormatting';

type Translate = ReturnType<typeof useI18n>['t'];

/** Completed Codemode calls summarize their script calls, failures included. */
const formatCodemodeSummary = (tool: ToolCallStatus, t: Translate): string | null => {
  const view = parseCodemodeResult(tool);
  if (!view) return null;
  return view.failedCalls > 0
    ? t('chat.codemode.summaryWithFailures', { count: view.calls.length, failed: view.failedCalls })
    : t('chat.codemode.summary', { count: view.calls.length });
};

const CHECK_SVG = (
  <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
    <path d="M3 6l2 2 4-4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

const CHEVRON_SVG = (
  <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
    <path d="M3 4l2 2 2-2" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

function formatThinkingDuration(startedAt?: number, finishedAt?: number): string {
  if (!startedAt || !finishedAt || finishedAt <= startedAt) return '';
  return `${Math.max(1, Math.round((finishedAt - startedAt) / 1000))}s`;
}

function summarizeThinking(text: string): string {
  const firstLine = text.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? '';
  return firstLine.length > 68 ? `${firstLine.slice(0, 65)}...` : firstLine;
}

const ThinkingStepRow = memo(function ThinkingStepRow({
  step,
  isLive,
}: {
  step: Extract<ChatProcessStep, { type: 'thinking' }>;
  isLive: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const open = isLive || expanded;
  const dur = formatThinkingDuration(step.startedAt, step.finishedAt);
  const summary = summarizeThinking(step.text);

  useEffect(() => {
    if (!isLive) return;
    const rafId = window.requestAnimationFrame(() => {
      if (bodyRef.current) {
        bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [isLive, step.text]);

  return (
    <div className={`chat-tool-call chat-thinking-step${isLive ? ' chat-thinking-step--live' : ''}`}>
      <Button
        variant="icon"
        size="xs"
        className="chat-tool-call-header chat-tool-call-header--expandable"
        aria-expanded={open}
        onClick={() => setExpanded(prev => !prev)}
      >
        <span className="chat-tool-call-icon">
          <span className={`chat-thinking-dot${isLive ? ' chat-thinking-dot--live' : ''}`} aria-hidden="true" />
        </span>
        <span className="chat-tool-call-sig" title={summary || 'Thinking'}>
          <span className={`chat-tool-call-label${isLive ? ' chat-thinking-label--live' : ''}`}>
            {isLive ? 'Thinking' : summary ? `Thought · ${summary}` : 'Thought'}
          </span>
        </span>
        {!isLive && dur && <span className="chat-thinking-duration">{dur}</span>}
        <span className={`chat-tool-call-chevron${open ? ' chat-tool-call-chevron--open' : ''}`}>
          {CHEVRON_SVG}
        </span>
      </Button>
      <div className={`chat-tool-details-reveal${open ? ' chat-tool-details-reveal--open' : ''}`}>
        <div className="chat-tool-details-reveal__inner">
          <div
            ref={bodyRef}
            className={`chat-thinking-body${isLive ? ' chat-thinking-body--live' : ''}`}
          >
            {step.text}
          </div>
        </div>
      </div>
    </div>
  );
});

export const ChatToolCalls = ({
  tools,
  steps,
  collapsed,
  expandedTools,
  showSectionHeader,
  isStreaming = false,
  liveDetailsOpen = false,
  onToggleSection,
  onToggleToolExpand,
  onSessionJump,
}: ChatToolCallsProps) => {
  const { t, language } = useI18n();
  const [inspectDispatch, setInspectDispatch] = useState(false);
  const displayTools = useMemo(() => tools.map(tool => ({
    tool,
    status: displayToolStatus(tool),
  })), [tools]);
  const statusByToolId = useMemo(
    () => new Map(displayTools.map(entry => [entry.tool.id, entry.status])),
    [displayTools],
  );
  const counts = useMemo(() => ({
    queued: displayTools.filter(({ status }) => status === 'queued').length,
    running: displayTools.filter(({ status }) => status === 'running').length,
    succeeded: displayTools.filter(({ status }) => status === 'succeeded').length,
    failed: displayTools.filter(({ status }) => status === 'failed').length,
    cancelled: displayTools.filter(({ status }) => status === 'cancelled').length,
  }), [displayTools]);
  const thinkingCount = useMemo(
    () => (steps ? steps.filter(step => step.type === 'thinking').length : 0),
    [steps],
  );
  const hasLiveThinking = useMemo(
    () => Boolean(isStreaming && steps?.some(step => step.type === 'thinking' && step.finishedAt === undefined)),
    [isStreaming, steps],
  );
  const workedSec = useMemo(() => {
    let minStart = Number.POSITIVE_INFINITY;
    let maxEnd = 0;
    for (const tool of tools) {
      if (tool.startedAt) minStart = Math.min(minStart, tool.startedAt);
      if (tool.finishedAt) maxEnd = Math.max(maxEnd, tool.finishedAt);
    }
    for (const step of steps ?? []) {
      if (step.type === 'thinking') {
        if (step.startedAt) minStart = Math.min(minStart, step.startedAt);
        if (step.finishedAt) maxEnd = Math.max(maxEnd, step.finishedAt);
      }
    }
    if (!Number.isFinite(minStart) || maxEnd <= minStart) return null;
    return Math.max(1, Math.round((maxEnd - minStart) / 1000));
  }, [tools, steps]);
  const single = displayTools.length === 1 && thinkingCount === 0 ? displayTools[0] : undefined;
  const completedLabel = (() => {
    if (counts.running > 0 || counts.queued > 0) {
      return t('chat.toolCalls.runningSummary', {
        running: counts.running + counts.queued,
        succeeded: counts.succeeded,
        failed: counts.failed,
      });
    }
    if (counts.failed > 0 || counts.cancelled > 0) {
      return t('chat.toolCalls.summary', counts);
    }
    const parts: string[] = [];
    if (thinkingCount > 0) parts.push(`${thinkingCount} ${thinkingCount === 1 ? 'thought' : 'thoughts'}`);
    if (counts.succeeded > 0) parts.push(`${counts.succeeded} ${counts.succeeded === 1 ? 'tool' : 'tools'}`);
    const detail = parts.join(', ');
    if (workedSec !== null && detail) return `Worked for ${workedSec}s · ${detail}`;
    if (detail) return `Worked · ${detail}`;
    return t('chat.toolCalls.completed', { count: counts.succeeded });
  })();
  const hasLiveTools = counts.running > 0 || counts.queued > 0 || hasLiveThinking;
  const singleCodemodeSummary = single ? formatCodemodeSummary(single.tool, t) : null;
  const summaryLabel = single && singleCodemodeSummary
    ? singleCodemodeSummary
    : single && (hasLiveTools || single.status === 'succeeded')
      ? formatToolDescription(single.tool) ?? formatToolLabel(single.tool.name, single.status, t)
      : completedLabel;

  const delegationTools = useMemo(
    () => displayTools.filter(({ tool }) => tool.name === 'delegate_to_workspace' || tool.name === 'worker_dispatch'),
    [displayTools],
  );

  // Successful dispatch rows already have actionable cards. Keep raw payloads
  // available without repeating every dispatch above the same set of Workers.
  const compactDispatch = isH5AgentTab() && showSectionHeader && !isStreaming &&
    !thinkingCount && tools.length > 0 && displayTools.every(({ tool, status }) => {
      if (status !== 'succeeded' || tool.name !== 'worker_dispatch') return false;
      const worker = parseWorkerDispatchCard(tool, status);
      return worker?.ptySessionId && !worker.error;
    });
  const sectionLabel = compactDispatch
    ? (language === 'zh' ? 'Worker 派发详情' : 'Worker dispatch details')
    : summaryLabel;
  const toggle = () => {
    if (compactDispatch) setInspectDispatch(collapsed || !inspectDispatch);
    if (!compactDispatch || collapsed) onToggleSection();
  };

  if (collapsed || (compactDispatch && !inspectDispatch)) {
    return (
      <>
        <button
          type="button"
          className="chat-tool-calls chat-tool-calls--collapsed"
          aria-expanded="false"
          aria-label={t('chat.toolCalls.expandSection', { count: tools.length || thinkingCount })}
          onClick={toggle}
        >
          <span className="chat-tool-call-icon">
            {hasLiveTools ? (
              <SpinnerIcon size={12} className="chat-tool-call-spinner" />
            ) : counts.failed > 0 ? (
              <span aria-hidden="true">!</span>
            ) : counts.cancelled > 0 ? (
              <span aria-hidden="true">×</span>
            ) : CHECK_SVG}
          </span>
          <span className="chat-tool-calls-summary" title={sectionLabel}>{sectionLabel}</span>
          <span className="chat-tool-call-chevron">{CHEVRON_SVG}</span>
        </button>
        <DelegationCards items={delegationTools} />
      </>
    );
  }

  const renderToolRow = (tool: ToolCallStatus, status: ToolCallStatus['status']) => {
    const canToggle = !!(tool.result || tool.error || tool.args !== undefined || tool.partialInput);
    const expanded = expandedTools.has(tool.id);
    const description = formatCodemodeSummary(tool, t) ?? formatToolDescription(tool);
    const label = description ?? formatToolLabel(tool.name, status, t);
    const signature = formatToolSignature(tool.name, tool.args);
    const showRawName = !description && (
      !TOOL_LABEL_SLUGS[tool.name]
      || status === 'failed'
      || status === 'cancelled'
    );
    const durationMs = tool.startedAt && tool.finishedAt && tool.finishedAt > tool.startedAt
      ? tool.finishedAt - tool.startedAt
      : 0;
    const durationLabel = durationMs >= 100
      ? (durationMs < 10_000 ? `${(durationMs / 1000).toFixed(1)}s` : `${Math.round(durationMs / 1000)}s`)
      : null;
    const headerTitle = description ? `${description} · ${signature}` : signature;
    const headerContent = (
      <>
        <span className="chat-tool-call-icon">
          {status === 'running' || status === 'queued' ? (
            <SpinnerIcon size={12} className="chat-tool-call-spinner" />
          ) : status === 'failed' ? (
            <span aria-hidden="true">!</span>
          ) : status === 'cancelled' ? (
            <span aria-hidden="true">×</span>
          ) : CHECK_SVG}
        </span>
        <span className="chat-tool-call-sig" title={headerTitle}>
          <span className="chat-tool-call-label">{label}</span>
          {showRawName && <span className="chat-tool-call-name">{tool.name}</span>}
        </span>
        {durationLabel && (
          <span className="chat-tool-call-duration" aria-hidden="true">
            {durationLabel}
          </span>
        )}
        {canToggle && (
          <span className={`chat-tool-call-chevron${expanded ? ' chat-tool-call-chevron--open' : ''}`}>
            {CHEVRON_SVG}
          </span>
        )}
      </>
    );

    return (
      <div key={tool.id} className={`chat-tool-call chat-tool-call--${status}`}>
        {canToggle ? (
          <button
            type="button"
            className="chat-tool-call-header chat-tool-call-header--expandable"
            aria-expanded={expanded}
            aria-label={expanded
              ? t('chat.toolCalls.collapseResult', { name: tool.name })
              : t('chat.toolCalls.expandResult', { name: tool.name })}
            onClick={() => onToggleToolExpand(tool.id)}
          >
            {headerContent}
          </button>
        ) : (
          <div className="chat-tool-call-header">
            {headerContent}
          </div>
        )}
        <ChatToolCallDetails tool={tool} expanded={expanded} />
      </div>
    );
  };

  const hasTimeline = (steps?.length ?? displayTools.length) > 1;
  const toolList = (
    <div className={`chat-tool-calls${hasTimeline ? ' chat-tool-calls--timeline' : ''}`}>
      {showSectionHeader && (tools.length > 0 || thinkingCount > 0) && (
        <button
          type="button"
          className="chat-tool-calls-section-header"
          aria-expanded="true"
          aria-label={t('chat.toolCalls.collapseSection', { count: tools.length || thinkingCount })}
          onClick={toggle}
        >
          <span className="chat-tool-calls-summary" title={sectionLabel}>{sectionLabel}</span>
          <span className="chat-tool-call-chevron chat-tool-call-chevron--open">
            {CHEVRON_SVG}
          </span>
        </button>
      )}
      {steps
        ? steps.map((step, idx) => step.type === 'thinking'
            ? <ThinkingStepRow key={step.key} step={step} isLive={isStreaming && step.finishedAt === undefined && idx === steps.length - 1} />
            : renderToolRow(step.tool, statusByToolId.get(step.tool.id) ?? displayToolStatus(step.tool)))
        : displayTools.map(({ tool, status }) => renderToolRow(tool, status))}
    </div>
  );

  if (isStreaming) {
    return (
      <>
        <div
          className={`chat-tool-details-reveal${liveDetailsOpen ? ' chat-tool-details-reveal--open' : ''}`}
          aria-hidden={!liveDetailsOpen}
        >
          <div className="chat-tool-details-reveal__inner">
            {toolList}
          </div>
        </div>
        <DelegationCards items={delegationTools} />
      </>
    );
  }

  return (
    <>
      {toolList}
      <DelegationCards items={delegationTools} />
    </>
  );
};
