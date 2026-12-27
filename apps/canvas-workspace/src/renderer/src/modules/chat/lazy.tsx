import { Suspense, type ComponentProps } from 'react';
import { useI18n } from '../../i18n';
import { preloadableLazy } from '../../shared/preloadableLazy';

// Chat surfaces pull markdown-it + the whole chat component tree. React.lazy
// keeps that out of the eagerly-parsed entry chunk (C3); each surface loads on
// first use (the right-dock panel on first open, the page on first /chat visit,
// or earlier from the shell's idle preload), off the startup critical path.
// highlight.js + its 36 grammars stay lazy until a code block actually renders.
const ChatPageInner = preloadableLazy(() => import('./components/ChatPage').then((m) => ({ default: m.ChatPage })));
const ChatPanelInner = preloadableLazy(() => import('./components/ChatPanel').then((m) => ({ default: m.ChatPanel })));

export const preloadChatSurfaces = () => Promise.all([
  ChatPageInner.preload(),
  ChatPanelInner.preload(),
]);

export const ChatPageLazy = (props: ComponentProps<typeof ChatPageInner>) => (
  <Suspense fallback={null}>
    <ChatPageInner {...props} />
  </Suspense>
);

const ChatPanelLoading = () => {
  const { t } = useI18n();
  return (
    <div role="status" style={{ margin: 'auto', color: 'var(--text-secondary)' }}>
      {t('chat.loadingSession')}
    </div>
  );
};

export const ChatPanelLazy = (props: ComponentProps<typeof ChatPanelInner>) => (
  <Suspense fallback={<ChatPanelLoading />}>
    <ChatPanelInner {...props} />
  </Suspense>
);
