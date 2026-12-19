import { useSyncExternalStore } from 'react';
import { isH5AgentTab } from '../../../../shared/canvasMotion';

function subscribe(listener: () => void) {
  window.addEventListener('pulse-h5-tab-change', listener);
  window.addEventListener('resize', listener);
  return () => {
    window.removeEventListener('pulse-h5-tab-change', listener);
    window.removeEventListener('resize', listener);
  };
}

function layout() {
  if (isH5AgentTab()) return 'agent';
  return typeof window !== 'undefined' && window.matchMedia?.('(max-width: 640px)').matches
    ? 'compact'
    : 'desktop';
}

export const useWorkerLayout = () => useSyncExternalStore(subscribe, layout, layout);
