import './index.css';
import { AGENT_REGISTRY } from '../../../../../config/agentRegistry';
import { AgentIcon } from '../AgentIcon';
import { truncatePath } from '../utils/terminal';
import { useI18n } from '../../../../../i18n';
import { agentCardCopy } from '../copy';
import { getCodingAgentResumeBinding } from '../../../session/sessionLifecycle';

interface AgentRestartProps {
  agentType: string;
  cwd?: string;
  prompt?: string;
  cliSessionId?: string;
  codexSessionId?: string;
  piSessionKey?: string;
  onRestart: () => void;
  onEdit: () => void;
}

const FolderGlyph = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path
      d="M2 4.5A1.5 1.5 0 013.5 3H6l1.5 1.5h5A1.5 1.5 0 0114 6v5.5a1.5 1.5 0 01-1.5 1.5h-9A1.5 1.5 0 012 11.5v-7z"
      stroke="currentColor"
      strokeWidth="1.3"
    />
  </svg>
);

const ChatGlyph = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path
      d="M2.5 4.5A1.5 1.5 0 014 3h8a1.5 1.5 0 011.5 1.5v5A1.5 1.5 0 0112 11H6.5L4 13.2V11A1.5 1.5 0 012.5 9.5v-5z"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinejoin="round"
    />
  </svg>
);

const CheckGlyph = () => (
  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.2" />
    <path
      d="M5 8.2l2.1 2L11 6.5"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

const WarningGlyph = () => (
  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path
      d="M7.1 2.5L1.5 12.5A1 1 0 002.4 14h11.2a1 1 0 00.9-1.5L8.9 2.5a1 1 0 00-1.8 0z"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinejoin="round"
    />
    <path d="M8 6v3.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    <circle cx="8" cy="11.5" r="0.7" fill="currentColor" />
  </svg>
);

const PlayGlyph = () => (
  <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d="M4 3l9 5-9 5V3z" fill="currentColor" />
  </svg>
);

const PencilGlyph = () => (
  <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path
      d="M11 2.5l2.5 2.5L5 13.5H2.5V11L11 2.5z"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinejoin="round"
    />
  </svg>
);

export const AgentRestart = ({
  agentType,
  cwd,
  prompt,
  cliSessionId,
  codexSessionId,
  piSessionKey,
  onRestart,
  onEdit,
}: AgentRestartProps) => {
  const { t, language } = useI18n();
  const copy = agentCardCopy(language);
  const agentDef = AGENT_REGISTRY.find((a) => a.id === agentType);
  const cwdDisplay = cwd ? truncatePath(cwd, 36) : copy.workingDirectory;
  const hasPrompt = !!(prompt && prompt.trim().length > 0);
  const promptPreview = hasPrompt ? t('agent.promptSaved') : t('agent.promptNotProvided');
  // Only offer "resume" when this node's conversation is addressable on its
  // own. Never a bare "continue the latest session" fallback (Codex `--last`,
  // AGY `-c`, `pi -c` against the shared default directory) — that can attach
  // the node to a sibling node's conversation, or to one the user started by
  // hand. Pi qualifies via its per-node `--session-dir`, which makes
  // `--continue` scan only this node's directory (`piSessionDirArg`).
  const { canResume } = getCodingAgentResumeBinding({
    sessionId: '',
    agentType,
    cliSessionId,
    codexSessionId,
    piSessionKey,
  });
  const restartLabel = canResume ? t('agent.resumeSession') : t('agent.restartSession');
  const restartTitle = canResume
    ? copy.resumeTitle.replace('{agent}', agentDef?.label ?? 'agent')
    : copy.restartTitle;
  // `canResume` is a CAPABILITY, so the no-resume copy must not assert a
  // CAUSE. This view is reached by an app relaunch, by a PTY that ended, and
  // by Back-from-"Edit initial parameters" — the old wording claimed the app
  // had restarted, which was wrong in two of the three. Still reachable: a
  // node whose first launch predates its agent's session binding, and any
  // future agent that cannot address one conversation.
  const warningText = canResume
    ? t('agent.resumeWarning')
    : t('agent.restartWarning');

  return (
    <div className="agent-body-wrap agent-body-wrap--restart">
      <div className="agent-card">
        <div className="agent-card-body">
          <div className="agent-section-title">{t('agent.savedConfigTitle')}</div>

          <div className="agent-saved-list">
            <div className="agent-saved-row" title={agentDef?.label ?? agentType}>
              <span className="agent-saved-row-left">
                <AgentIcon id={agentType} size={16} />
                <span className="agent-saved-row-label">
                  {agentDef?.label ?? 'Coding Agent'}
                </span>
              </span>
              <span className="agent-saved-row-check"><CheckGlyph /></span>
            </div>

            <div className="agent-saved-row" title={cwd ?? ''}>
              <span className="agent-saved-row-left">
                <FolderGlyph />
                <span className="agent-saved-row-label agent-saved-row-label--mono">
                  {cwdDisplay}
                </span>
              </span>
              <span className="agent-saved-row-check"><CheckGlyph /></span>
            </div>

            <div className="agent-saved-row" title={prompt ?? ''}>
              <span className="agent-saved-row-left">
                <ChatGlyph />
                <span className="agent-saved-row-label">{copy.initialPrompt}</span>
              </span>
              <span className="agent-saved-row-meta">{promptPreview}</span>
            </div>
          </div>

          <div className="agent-warning">
            <span className="agent-warning-icon"><WarningGlyph /></span>
            <span className="agent-warning-text">{warningText}</span>
          </div>
        </div>

        <div className="agent-card-footer agent-card-footer--restart">
          <button
            type="button"
            className="agent-primary-btn"
            onClick={onRestart}
            title={restartTitle}
          >
            <PlayGlyph />
            {restartLabel}
          </button>
          {!canResume && (
            <button
              type="button"
              className="agent-secondary-btn"
              onClick={onEdit}
              title="Edit initial parameters"
            >
              <PencilGlyph />
              {t('agent.editParams')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

