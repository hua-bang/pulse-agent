import { useSyncExternalStore } from 'react';
import { isH5AgentTab, isMobileWebViewport } from '../../../../shared/canvasMotion';

function subscribe(listener: () => void) {
  window.addEventListener('pulse-h5-tab-change', listener);
  window.addEventListener('resize', listener);
  return () => {
    window.removeEventListener('pulse-h5-tab-change', listener);
    window.removeEventListener('resize', listener);
  };
}

export function hasWorkerViews() {
  return isH5AgentTab() || (!isMobileWebViewport() && window.canvasWorkspace?.pty?.workerRuntime !== undefined);
}

export function canControlWorker() {
  return isH5AgentTab()
    ? document.documentElement.dataset.pulseH5Runtime === 'true'
    : !isMobileWebViewport() && window.canvasWorkspace?.pty?.workerRuntime === true;
}

function layout() {
  if (isH5AgentTab()) return 'agent';
  return typeof window !== 'undefined' && window.matchMedia?.('(max-width: 640px)').matches
    ? 'compact'
    : 'desktop';
}

export const useWorkerLayout = () => useSyncExternalStore(subscribe, layout, layout);
