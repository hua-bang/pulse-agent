// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../../../i18n';
import { SharedChatRoomBar } from '../SharedChatRoomBar';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('SharedChatRoomBar', () => {
  let host: HTMLDivElement | null = null;

  afterEach(() => {
    host?.remove();
    host = null;
  });

  it('omits senderName for self queued items, shows sender badge for peers, and cancels self items', () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const onCancelQueued = vi.fn();

    act(() => {
      root.render(
        <I18nProvider>
          <SharedChatRoomBar
            active
            typingPeers={[]}
            queue={[
              {
                id: 'q-self',
                clientId: 'self',
                senderName: 'jasperhu',
                message: '如何了',
                createdAt: 1,
                self: true,
              },
              {
                id: 'q-peer',
                clientId: 'peer-1',
                senderName: 'Alice',
                message: 'check status',
                createdAt: 2,
                self: false,
              },
            ]}
            onCancelQueued={onCancelQueued}
          />
        </I18nProvider>,
      );
    });

    const items = host.querySelectorAll('.chat-room-bar__queue-item');
    expect(items).toHaveLength(2);
    expect(items[0].querySelector('.chat-room-bar__queue-sender')).toBeNull();
    expect(items[0].textContent).not.toContain('jasperhu');
    expect(items[0].textContent).toContain('如何了');

    expect(items[1].querySelector('.chat-room-bar__queue-sender')?.textContent).toBe('Alice');
    expect(items[1].textContent).toContain('check status');
    expect(items[1].querySelector('.chat-room-bar__queue-cancel')).toBeNull();

    act(() => {
      items[0].querySelector<HTMLButtonElement>('.chat-room-bar__queue-cancel')?.click();
    });
    expect(onCancelQueued).toHaveBeenCalledWith('q-self');

    act(() => root.unmount());
  });
});
