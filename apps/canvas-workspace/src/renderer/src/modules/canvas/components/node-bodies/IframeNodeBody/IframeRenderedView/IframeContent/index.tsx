import { useEffect, useState, type RefObject } from 'react';
import './index.css';
import type { Artifact } from '../../../../../../../types';
import { Button } from '../../../../../../../components/ui';
import { STREAMING_SHELL } from '../../../../../../artifacts/rendering';
import { markOnce } from '../../../../../../../perf/monitor';
import { useI18n } from '../../../../../../../i18n';
import { leavePageCopy } from '../../../../../../../platform/browser/useUnloadPrompt';
import { IframeOverviewBadge } from '../../IframeOverviewBadge';
import type { LoadState } from '../../types';

const isExternalWebUrl = (raw: string): boolean => {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return typeof window === 'undefined' || parsed.origin !== window.location.origin;
  } catch {
    return false;
  }
};

const extractHost = (raw: string): string => {
  try {
    return new URL(raw).host;
  } catch {
    return raw;
  }
};

interface IframeContentView {
  renderMode: 'url' | 'html';
  mode?: string;
  url: string;
  title?: string;
  faviconUrl?: string;
  streamingActive: boolean;
  isResizing?: boolean;
  isArtifactMode: boolean;
  artifact: Artifact | null;
  inspectableHtml: string;
  localUrl: string;
  nodeId: string;
  shouldMountInlineFrame: boolean;
  webviewDiscarded: boolean;
  discardSnapshot: string | null;
  loadState: LoadState;
  loadError: string | null;
  /** The page's beforeunload handler vetoed a toolbar reload/back/forward. */
  unloadBlocked: boolean;
  webviewKey: number;
}

interface IframeContentRefs {
  frameHostRef: RefObject<HTMLDivElement>;
  renderIframeRef: RefObject<HTMLIFrameElement>;
  streamIframeRef: RefObject<HTMLIFrameElement>;
  webviewHostRef: RefObject<HTMLDivElement>;
}

interface IframeContentActions {
  reload: () => void;
  openExternal: () => void;
  wakeWebview: () => void;
  leavePage: () => void;
  stayOnPage: () => void;
}

export const IframeContent = ({
  view,
  refs,
  actions,
}: {
  view: IframeContentView;
  refs: IframeContentRefs;
  actions: IframeContentActions;
}) => {
  const { language, t } = useI18n();
  const leaveCopy = leavePageCopy(language);
  const [forceEmbed, setForceEmbed] = useState(false);
  const isMobileWeb = typeof document !== 'undefined' && Boolean(document.documentElement.dataset.pulseH5Tab);
  const showWebExternalCard = isMobileWeb && view.renderMode === 'url' && isExternalWebUrl(view.url) && !forceEmbed;

  useEffect(() => {
    setForceEmbed(false);
  }, [view.url]);

  useEffect(() => {
    if (view.nodeId !== 'node-welcome-download' || !view.localUrl) return undefined;
    const handleMessage = (event: MessageEvent) => {
      if (event.source !== refs.renderIframeRef.current?.contentWindow) return;
      if (event.data?.type === 'pulse-canvas-welcome-content-ready') {
        markOnce('welcome:local-content-ready');
      }
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [refs.renderIframeRef, view.localUrl, view.nodeId]);

  return (
    <div className={`iframe-frame-wrapper${view.streamingActive ? ' iframe-frame-wrapper--streaming' : ''}`}>
      {view.streamingActive && <div className="iframe-shimmer-bar" />}
      {view.isResizing && <div className="iframe-pointer-shield" aria-hidden="true" />}
      <IframeOverviewBadge mode={view.renderMode} url={view.url} title={view.title} faviconUrl={view.faviconUrl} />
      {view.renderMode === 'url' ? (
        <>
          <div ref={refs.webviewHostRef} key={view.webviewKey} className="iframe-frame-host" />
          {showWebExternalCard && (
            <div className="iframe-load-error">
              <div className="iframe-load-error-card">
                <div className="iframe-load-error-title">{view.title || extractHost(view.url)}</div>
                <div className="iframe-load-error-message">{view.url}</div>
                <div className="iframe-load-error-note">
                  {language === 'zh'
                    ? '浏览器出于安全策略会拦截大部分外部网页（如 GitHub、Notion）直接内嵌。可在新标签页打开，或尝试内嵌预览。'
                    : 'Browsers block embedding most external sites (such as GitHub or Notion) in iframes. Open in a new tab or try embedding.'}
                </div>
                <div className="iframe-load-error-actions">
                  <Button type="button" variant="primary" size="sm" onClick={actions.openExternal}>
                    {language === 'zh' ? '在新标签页打开' : t('iframe.loadError.openExternal')}
                  </Button>
                  <Button type="button" variant="secondary" size="sm" onClick={() => setForceEmbed(true)}>
                    {language === 'zh' ? '尝试内嵌' : 'Try embed'}
                  </Button>
                </div>
              </div>
            </div>
          )}
          {!showWebExternalCard && view.loadState === 'queued' && !view.webviewDiscarded && (
            <div className="iframe-load-queued" role="status">
              {view.faviconUrl ? <img src={view.faviconUrl} alt="" /> : null}
              <strong>{view.title || t('node.type.webPage')}</strong>
              <span>{t('linkDrawer.waitingToLoad')}</span>
            </div>
          )}
          {view.webviewDiscarded && (
            <div
              className="iframe-discarded"
              role="button"
              tabIndex={0}
              title={t('iframe.sleeping.title')}
              onClick={actions.wakeWebview}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') actions.wakeWebview();
              }}
            >
              {view.discardSnapshot && <img className="iframe-discarded-snapshot" src={view.discardSnapshot} alt="" />}
              <div className="iframe-discarded-chip">{t('iframe.sleeping.chip')}</div>
            </div>
          )}
          {view.unloadBlocked && (
            <div className="iframe-leave-prompt" role="alertdialog" aria-label={leaveCopy.title}>
              <div className="iframe-leave-prompt-text">
                <strong>{leaveCopy.title}</strong>
                <span>{leaveCopy.message}</span>
              </div>
              <div className="iframe-leave-prompt-actions">
                <Button type="button" variant="secondary" size="xs" onClick={actions.stayOnPage}>
                  {leaveCopy.stay}
                </Button>
                <Button type="button" variant="primary" size="xs" onClick={actions.leavePage}>
                  {leaveCopy.leave}
                </Button>
              </div>
            </div>
          )}
          {view.loadState === 'failed' && (
            <div className="iframe-load-error">
              <div className="iframe-load-error-card">
                <div className="iframe-load-error-title">{t('iframe.loadError.title')}</div>
                <div className="iframe-load-error-message">{view.loadError ?? t('iframe.loadError.message')}</div>
                <div className="iframe-load-error-note">{t('iframe.loadError.note')}</div>
                <div className="iframe-load-error-actions">
                  <Button type="button" variant="primary" size="sm" onClick={actions.reload}>
                    {t('iframe.loadError.reload')}
                  </Button>
                  <Button type="button" variant="secondary" size="sm" onClick={actions.openExternal}>
                    {t('iframe.loadError.openExternal')}
                  </Button>
                </div>
              </div>
            </div>
          )}
        </>
      ) : view.streamingActive ? (
        <iframe ref={refs.streamIframeRef} key="stream-shell" className="iframe-frame" srcDoc={STREAMING_SHELL} sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox" title={t('iframe.generatingFrame')} />
      ) : !view.shouldMountInlineFrame ? (
        <div ref={refs.frameHostRef} className="iframe-frame iframe-frame--pending" aria-hidden="true" />
      ) : (
        <iframe
          ref={refs.renderIframeRef}
          key={view.isArtifactMode ? `artifact-${view.artifact?.currentVersionId ?? 'loading'}` : view.webviewKey}
          className="iframe-frame"
          src={view.localUrl || undefined}
          srcDoc={view.localUrl ? undefined : view.inspectableHtml}
          onLoad={view.nodeId === 'node-welcome-download' && !view.localUrl
            ? () => markOnce('welcome:local-content-ready')
            : undefined}
          sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"
          title={view.isArtifactMode
            ? `Artifact: ${view.artifact?.title ?? 'loading'}`
            : view.mode === 'ai' ? 'AI-generated preview' : 'HTML preview'}
        />
      )}
    </div>
  );
};
