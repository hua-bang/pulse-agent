/**
 * Right-dock tab content that previews one artifact with live updates and
 * a pin-to-canvas control. Tab chrome (label, close, switching) lives in
 * shared/dockPort; the loaded artifact's title is reported up via
 * `onTitleChange` so the tab label tracks renames.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Artifact, ArtifactVersion } from '../../../../types';
import {
  ARTIFACT_CAPABILITY_MESSAGE,
  ARTIFACT_CAPABILITY_RESPONSE,
  type ArtifactCapabilityName,
} from '../../../../../../shared/artifact-capabilities';
import { useAppShell } from '../../../../shared/appShell';
import { Button, SegmentedControl, Select } from '../../../../components/ui';
import { renderMermaidSource, type MermaidRenderResult } from '../../../../utils/mermaid';
import { useResolvedTheme } from '../../../../shared/theme';
import { buildCapabilityBridgeScript } from '../capabilityBridge';
import './index.css';

const TYPE_LABEL: Record<string, string> = {
  html: 'HTML',
  svg: 'SVG',
  mermaid: 'Mermaid',
};

interface ArtifactTabViewProps {
  workspaceId: string;
  artifactId: string;
  onTitleChange?: (title: string) => void;
}

export const ArtifactTabView = ({ workspaceId, artifactId, onTitleChange }: ArtifactTabViewProps) => {
  const [artifact, setArtifact] = useState<Artifact | null>(null);
  const [pinning, setPinning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { notify } = useAppShell();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  // Relay declared-capability calls from the sandboxed page to main and the
  // result back; surface an audit toast for every successful write so the
  // user sees each one outside the page too.
  const capabilities = artifact?.capabilities;
  useEffect(() => {
    if (!capabilities?.length) return;
    const onMessage = (event: MessageEvent) => {
      const frame = iframeRef.current;
      if (!frame || event.source !== frame.contentWindow) return;
      const data = event.data as {
        type?: string;
        id?: string;
        capability?: string;
        payload?: unknown;
      };
      if (data?.type !== ARTIFACT_CAPABILITY_MESSAGE || !data.id || !data.capability) return;
      void window.canvasWorkspace.artifactCapabilities
        .invoke({
          workspaceId,
          artifactId,
          capability: data.capability as ArtifactCapabilityName,
          payload: (data.payload ?? {}) as never,
        })
        .then((result) => {
          frame.contentWindow?.postMessage(
            { type: ARTIFACT_CAPABILITY_RESPONSE, id: data.id, result },
            '*',
          );
          if (result.ok && result.summary) {
            notify({ tone: 'success', title: result.summary, description: '', autoCloseMs: 4000 });
          }
        });
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [capabilities, workspaceId, artifactId, notify]);

  // Load + subscribe for the lifetime of the (workspace, artifact) pair.
  useEffect(() => {
    let cancelled = false;
    setArtifact(null);
    setError(null);

    const refresh = async () => {
      const result = await window.canvasWorkspace.artifacts.get(workspaceId, artifactId);
      if (cancelled) return;
      if (!result?.ok || !result.artifact) {
        setError(result?.error ?? 'Artifact not found');
        setArtifact(null);
        return;
      }
      setArtifact(result.artifact);
    };

    void refresh();

    const unsubscribe = window.canvasWorkspace.artifacts.onChange((event) => {
      if (event.workspaceId !== workspaceId) return;
      if (event.artifactId !== artifactId) return;
      if (event.kind === 'delete') {
        setArtifact(null);
        setError('Artifact was deleted');
        return;
      }
      void refresh();
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [workspaceId, artifactId]);

  const onTitleChangeRef = useRef(onTitleChange);
  onTitleChangeRef.current = onTitleChange;
  const title = artifact?.title;
  useEffect(() => {
    if (title) onTitleChangeRef.current?.(title);
  }, [title]);

  const viewedVersion: ArtifactVersion | null = useMemo(() => {
    if (!artifact) return null;
    return (
      artifact.versions.find(v => v.id === artifact.currentVersionId)
      ?? artifact.versions[artifact.versions.length - 1]
      ?? null
    );
  }, [artifact]);

  const handlePin = useCallback(async () => {
    if (!artifact || artifact.pinnedNodeId || pinning) return;
    setPinning(true);
    try {
      const result = await window.canvasWorkspace.artifacts.pinToCanvas(workspaceId, artifactId, {});
      if (!result.ok) setError(result.error ?? 'Pin failed');
    } finally {
      setPinning(false);
    }
  }, [workspaceId, artifactId, artifact, pinning]);

  // Newest first. Switching writes currentVersionId back to the record, so
  // every projection (this tab, the canvas mirror node) follows via the
  // artifact:change broadcast — an old version becomes "current" again,
  // which is also the rollback gesture.
  const versionOptions = useMemo(() => {
    if (!artifact) return [];
    const total = artifact.versions.length;
    return [...artifact.versions].reverse().map((version, index) => ({
      value: version.id,
      label: `v${total - index}`,
      description: new Date(version.createdAt).toLocaleString(),
    }));
  }, [artifact]);

  const handleVersionChange = useCallback((versionId: string) => {
    void window.canvasWorkspace.artifacts.update(workspaceId, artifactId, { currentVersionId: versionId });
  }, [workspaceId, artifactId]);

  const [viewMode, setViewMode] = useState<'preview' | 'code'>('preview');
  const [copied, setCopied] = useState(false);

  const handleCopySource = () => {
    if (!viewedVersion) return;
    void navigator.clipboard?.writeText(viewedVersion.content).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    });
  };

  const handleDownloadSource = () => {
    if (!artifact || !viewedVersion) return;
    const ext = artifact.type === 'svg' ? 'svg' : artifact.type === 'mermaid' ? 'mmd' : 'html';
    const blob = new Blob([viewedVersion.content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${(artifact.title || 'artifact').replace(/[^\w\u4e00-\u9fa5.-]+/g, '_')}.${ext}`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const renderBody = () => {
    if (error) {
      return <div className="artifact-drawer__empty">{error}</div>;
    }
    if (!artifact || !viewedVersion) {
      return <div className="artifact-drawer__empty">Loading…</div>;
    }
    if (viewMode === 'code') {
      return (
        <pre className="artifact-drawer__code-host">
          <code>{viewedVersion.content}</code>
        </pre>
      );
    }
    if (artifact.type === 'html') {
      const srcDoc = artifact.capabilities?.length
        ? buildCapabilityBridgeScript(artifact.capabilities) + viewedVersion.content
        : viewedVersion.content;
      return (
        <iframe
          key={viewedVersion.id}
          ref={iframeRef}
          className="artifact-drawer__frame"
          srcDoc={srcDoc}
          sandbox="allow-scripts"
          title={artifact.title}
        />
      );
    }
    if (artifact.type === 'svg') {
      return (
        <div
          className="artifact-drawer__svg-host"
          dangerouslySetInnerHTML={{ __html: viewedVersion.content }}
        />
      );
    }
    if (artifact.type === 'mermaid') {
      return (
        <ArtifactMermaid
          key={viewedVersion.id}
          source={viewedVersion.content}
        />
      );
    }
    return <div className="artifact-drawer__empty">Unsupported artifact type</div>;
  };

  return (
    <>
      {artifact && (
        <div className="artifact-drawer__toolbar">
          <span className="artifact-drawer__type-badge">{TYPE_LABEL[artifact.type] ?? artifact.type}</span>
          {viewedVersion && (
            <SegmentedControl
              ariaPattern="tab"
              ariaLabel="Artifact view mode"
              value={viewMode}
              options={[
                { id: 'preview', label: 'Preview' },
                { id: 'code', label: 'Code' },
              ]}
              onChange={(next) => setViewMode(next as 'preview' | 'code')}
            />
          )}
          <div className="artifact-drawer__toolbar-spacer" />
          {viewedVersion && (
            <>
              <Button
                variant="secondary"
                size="xs"
                className="artifact-drawer__action"
                onClick={handleCopySource}
              >
                {copied ? 'Copied' : 'Copy'}
              </Button>
              <Button
                variant="secondary"
                size="xs"
                className="artifact-drawer__action"
                onClick={handleDownloadSource}
              >
                Export
              </Button>
            </>
          )}
          {artifact.versions.length > 1 && viewedVersion && (
            <Select
              className="artifact-drawer__version-select"
              ariaLabel="Artifact version"
              value={viewedVersion.id}
              options={versionOptions}
              onChange={handleVersionChange}
            />
          )}
          {artifact.versions.length > 0 && (
            artifact.pinnedNodeId ? (
              <Button
                variant="secondary"
                size="xs"
                className="artifact-drawer__action"
                onClick={() => {
                  window.dispatchEvent(new CustomEvent('pulse-h5-focus-node', {
                    detail: { workspaceId, nodeId: artifact.pinnedNodeId },
                  }));
                }}
              >
                Show on canvas
              </Button>
            ) : (
              <button
                type="button"
                className="artifact-drawer__action artifact-drawer__action--primary"
                onClick={() => void handlePin()}
                disabled={pinning}
              >
                {pinning ? 'Pinning…' : 'Pin to canvas'}
              </button>
            )
          )}
        </div>
      )}
      <div className="artifact-drawer__body">{renderBody()}</div>
    </>
  );
};

const ArtifactMermaid = ({ source }: { source: string }) => {
  const [result, setResult] = useState<MermaidRenderResult | null>(null);
  // Re-render on theme change: the SVG bakes in the mermaid theme.
  const theme = useResolvedTheme();
  useEffect(() => {
    let cancelled = false;
    setResult(null);
    void renderMermaidSource(source).then(r => {
      if (!cancelled) setResult(r);
    });
    return () => { cancelled = true; };
  }, [source, theme]);

  if (!result) {
    return <div className="artifact-drawer__mermaid-host artifact-drawer__mermaid-host--loading">Rendering diagram…</div>;
  }
  if (!result.ok) {
    return (
      <div className="artifact-drawer__mermaid-host artifact-drawer__mermaid-host--error">
        <div className="artifact-drawer__mermaid-error-title">Mermaid render failed</div>
        <pre className="artifact-drawer__mermaid-error-detail">{result.error}</pre>
      </div>
    );
  }
  return (
    <div
      className="artifact-drawer__mermaid-host"
      dangerouslySetInnerHTML={{ __html: result.svg }}
    />
  );
};
