import { useEffect, useMemo, useState } from 'react';
import { useI18n, type I18nKey } from '../../../../../i18n';
import { Button } from '../../../../../components/ui';
import type { ToolCallStatus } from '../../../../../types';
import { parseCodemodeResult } from './codemodeResult';
import { CodemodeToolSections } from './CodemodeToolSections';

interface SessionRef {
  sessionId: string;
  workspaceId: string;
  workspaceName: string;
  date: string;
  messageCount: number;
  preview?: string;
  /** First matched message index — used for scroll-to on jump. */
  firstMatchIndex?: number;
}

interface Props {
  tool: ToolCallStatus;
  expanded: boolean;
}

const SESSION_TOOL_NAMES = new Set(['session_search', 'session_summary']);

/** Prefer the catalog sentence when the tool result names an approval error. */
const approvalErrorText = (
  tool: ToolCallStatus,
  t: (key: I18nKey, params?: Record<string, string>) => string,
): string | undefined => {
  if (!tool.error || !tool.result) return tool.error;
  try {
    const key = (JSON.parse(tool.result) as { errorKey?: unknown }).errorKey;
    if (key === 'chat.no' || key === 'chat.to') return t(key, { name: tool.name });
  } catch {
    // The result is not JSON. Show the stored sentence.
  }
  return tool.error;
};

const formatArgs = (args: unknown): string => {
  if (args === undefined || args === null) return '';
  if (typeof args === 'string') return args;
  try {
    return JSON.stringify(args, null, 2);
  } catch {
    return String(args);
  }
};

const RESULT_PREVIEW_LIMIT = 2000;
// Large payloads keep the raw slice path so expanding a chip stays cheap.
const RESULT_FORMAT_LIMIT = 100_000;
// JSON.parse rounds integers beyond 2^53; keep raw text so ids stay exact.
const UNSAFE_INTEGER_PATTERN = /\d{16,}/;

/** Pretty-print JSON object/array results so they read as structured data. */
const formatResult = (result: string): string => {
  if (result.length > RESULT_FORMAT_LIMIT || UNSAFE_INTEGER_PATTERN.test(result)) return result;
  const trimmed = result.trim();
  if (!/^[[{]/.test(trimmed)) return result;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === 'object'
      ? JSON.stringify(parsed, null, 2)
      : result;
  } catch {
    return result;
  }
};

const parseSessionRefs = (tool: ToolCallStatus): SessionRef[] | null => {
  if (
    tool.status !== 'succeeded'
    || !SESSION_TOOL_NAMES.has(tool.name)
    || !tool.result
  ) {
    return null;
  }
  try {
    const parsed = JSON.parse(tool.result) as {
      ok?: boolean;
      sessions?: Array<Record<string, unknown>>;
    };
    if (!parsed?.ok || !Array.isArray(parsed.sessions) || parsed.sessions.length === 0) {
      return null;
    }
    return parsed.sessions.map((session) => {
      const snippets = Array.isArray(session.snippets)
        ? session.snippets as Array<{ messageIndex?: number }>
        : [];
      const firstMatchIndex = snippets[0]?.messageIndex;
      return {
        sessionId: String(session.sessionId ?? ''),
        workspaceId: String(session.workspaceId ?? ''),
        workspaceName: String(session.workspaceName ?? ''),
        date: String(session.date ?? ''),
        messageCount: typeof session.messageCount === 'number' ? session.messageCount : 0,
        preview: typeof session.preview === 'string' ? session.preview : undefined,
        firstMatchIndex: typeof firstMatchIndex === 'number' ? firstMatchIndex : undefined,
      };
    }).filter(ref => ref.sessionId && ref.workspaceId);
  } catch {
    return null;
  }
};

const extractCanvasNodeRef = (tool: ToolCallStatus): { nodeId: string; title?: string } | null => {
  if (!/canvas|node/i.test(tool.name)) return null;
  const fromArgs = tool.args && typeof tool.args === 'object' ? (tool.args as Record<string, unknown>) : null;
  const argNodeId = typeof fromArgs?.nodeId === 'string'
    ? fromArgs.nodeId
    : typeof fromArgs?.id === 'string'
      ? fromArgs.id
      : undefined;
  const argTitle = typeof fromArgs?.title === 'string' ? fromArgs.title : undefined;
  if (tool.result) {
    try {
      const parsed = JSON.parse(tool.result) as Record<string, unknown>;
      const nestedNode = parsed.node && typeof parsed.node === 'object'
        ? (parsed.node as Record<string, unknown>)
        : null;
      const resId = typeof parsed.nodeId === 'string'
        ? parsed.nodeId
        : typeof parsed.id === 'string'
          ? parsed.id
          : typeof nestedNode?.id === 'string'
            ? nestedNode.id
            : undefined;
      const resTitle = typeof parsed.title === 'string'
        ? parsed.title
        : typeof nestedNode?.title === 'string'
          ? nestedNode.title
          : argTitle;
      if (resId) return { nodeId: resId, title: resTitle };
    } catch {
      // Non-JSON tool result.
    }
  }
  return argNodeId ? { nodeId: argNodeId, title: argTitle } : null;
};

export const ChatToolCallDetails = ({ tool, expanded }: Props) => {
  const { t, language } = useI18n();
  const errorText = approvalErrorText(tool, t);
  const sessionRefs = parseSessionRefs(tool);
  const canvasNodeRef = useMemo(() => extractCanvasNodeRef(tool), [tool]);
  const codemode = parseCodemodeResult(tool);
  const hasDetails = Boolean(tool.result || tool.error || tool.args !== undefined || tool.partialInput);
  const [shouldRenderDetails, setShouldRenderDetails] = useState(() => expanded);
  const [showFullOutput, setShowFullOutput] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const handleCopy = (key: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((curr) => (curr === key ? null : curr)), 1600);
    });
  };

  useEffect(() => {
    if (expanded) {
      setShouldRenderDetails(true);
      return undefined;
    }
    if (!shouldRenderDetails) return undefined;

    const timeout = window.setTimeout(() => setShouldRenderDetails(false), 180);
    return () => window.clearTimeout(timeout);
  }, [expanded, shouldRenderDetails]);

  const renderDetails = hasDetails && (expanded || shouldRenderDetails);
  const formattedResult = useMemo(
    () => (renderDetails && tool.result ? formatResult(tool.result) : ''),
    [renderDetails, tool.result],
  );
  const inputText = tool.args !== undefined ? formatArgs(tool.args) : (tool.partialInput ?? '');
  const isTruncated = formattedResult.length > RESULT_PREVIEW_LIMIT && !showFullOutput;

  return (
    <>
      {canvasNodeRef && (
        <div className="chat-session-refs">
          <Button
            variant="secondary"
            size="xs"
            className="chat-session-ref-chip chat-mention-chip--clickable chat-tool-node-chip"
            data-node-id={canvasNodeRef.nodeId}
            title={canvasNodeRef.title || canvasNodeRef.nodeId}
          >
            <span className="chat-session-ref-name">
              {language === 'zh' ? '定位节点' : 'Locate node'}
            </span>
            {canvasNodeRef.title && (
              <span className="chat-session-ref-preview">
                {canvasNodeRef.title.length > 36 ? `${canvasNodeRef.title.slice(0, 34)}…` : canvasNodeRef.title}
              </span>
            )}
          </Button>
        </div>
      )}
      {sessionRefs && (
        <div className="chat-session-refs">
          {sessionRefs.map(ref => (
            <button
              key={`${ref.workspaceId}:${ref.sessionId}`}
              type="button"
              className="chat-session-ref-chip"
              data-action="session-jump"
              data-session-id={ref.sessionId}
              data-workspace-id={ref.workspaceId}
              data-message-index={ref.firstMatchIndex}
              title={ref.preview || ref.sessionId}
            >
              <span className="chat-session-ref-icon">
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
                  <path d="M4 2.5h5M4 6h5M4 9.5h5M2 2.5h.01M2 6h.01M2 9.5h.01" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
                </svg>
              </span>
              <span className="chat-session-ref-name">{ref.workspaceName}</span>
              <span className="chat-session-ref-date">{ref.date}</span>
              <span className="chat-session-ref-count">
                {t('chat.toolCalls.messageCount', { count: ref.messageCount })}
              </span>
              {ref.preview && (
                <span className="chat-session-ref-preview">
                  {ref.preview.length > 40 ? `${ref.preview.slice(0, 38)}…` : ref.preview}
                </span>
              )}
            </button>
          ))}
        </div>
      )}
      {renderDetails && (
        <div
          className={`chat-tool-call-result-reveal${expanded ? ' chat-tool-call-result-reveal--open' : ''}`}
          aria-hidden={!expanded}
        >
          <div className="chat-tool-call-result-reveal__inner">
            <div className="chat-tool-call-result">
              {codemode ? <CodemodeToolSections tool={tool} view={codemode} /> : null}
              {!codemode && (tool.args !== undefined || tool.partialInput) && (
                <div className="chat-tool-call-section">
                  <div className="chat-tool-call-section-header">
                    <div className="chat-tool-call-section-label">
                      {tool.name} · {t('chat.toolCalls.input')}
                    </div>
                    <Button
                      variant="secondary"
                      size="xs"
                      className="chat-tool-call-copy-btn"
                      onClick={() => handleCopy('input', inputText)}
                    >
                      {copiedKey === 'input'
                        ? (language === 'zh' ? '已复制' : 'Copied')
                        : (language === 'zh' ? '复制' : 'Copy')}
                    </Button>
                  </div>
                  <pre>{inputText}</pre>
                </div>
              )}
              {!codemode && tool.result && (
                <div className="chat-tool-call-section">
                  <div className="chat-tool-call-section-header">
                    <div className="chat-tool-call-section-label">{t('chat.toolCalls.output')}</div>
                    <Button
                      variant="secondary"
                      size="xs"
                      className="chat-tool-call-copy-btn"
                      onClick={() => handleCopy('output', formattedResult)}
                    >
                      {copiedKey === 'output'
                        ? (language === 'zh' ? '已复制' : 'Copied')
                        : (language === 'zh' ? '复制' : 'Copy')}
                    </Button>
                  </div>
                  <pre>
                    {isTruncated
                      ? `${formattedResult.slice(0, RESULT_PREVIEW_LIMIT)}\n${t('chat.toolCalls.truncated')}`
                      : formattedResult}
                  </pre>
                  {formattedResult.length > RESULT_PREVIEW_LIMIT && (
                    <Button
                      variant="secondary"
                      size="xs"
                      className="chat-tool-call-expand-btn"
                      onClick={() => setShowFullOutput((prev) => !prev)}
                    >
                      {showFullOutput
                        ? (language === 'zh' ? '收起输出' : 'Show less')
                        : (language === 'zh' ? `展开全部（${formattedResult.length} 字符）` : `Show full output (${formattedResult.length} chars)`)}
                    </Button>
                  )}
                </div>
              )}
              {!codemode && tool.error && tool.error !== tool.result && (
                <div className="chat-tool-call-section chat-tool-call-section--error">
                  <div className="chat-tool-call-section-header">
                    <div className="chat-tool-call-section-label">{t('chat.toolCalls.error')}</div>
                    <Button
                      variant="secondary"
                      size="xs"
                      className="chat-tool-call-copy-btn"
                      onClick={() => handleCopy('error', errorText ?? '')}
                    >
                      {copiedKey === 'error'
                        ? (language === 'zh' ? '已复制' : 'Copied')
                        : (language === 'zh' ? '复制' : 'Copy')}
                    </Button>
                  </div>
                  <pre>{errorText}</pre>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
};
