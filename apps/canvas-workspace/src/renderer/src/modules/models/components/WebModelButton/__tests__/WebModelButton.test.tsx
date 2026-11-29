// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../../../i18n';
import { WebModelButton } from '../index';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let model = 'gpt-5.5';

afterEach(() => {
  if (root) act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

async function render() {
  (window as any).canvasWorkspace = {
    model: { status: vi.fn(async () => ({ ok: true, status: { resolvedModel: model } })) },
  };
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(<I18nProvider><WebModelButton /></I18nProvider>);
  });
}

describe('WebModelButton', () => {
  it('shows the Web model like the desktop switcher and opens settings on click', async () => {
    await render();
    const trigger = host!.querySelector<HTMLButtonElement>('.chat-model-switcher-btn')!;
    expect(trigger.textContent).toContain('gpt-5.5');

    const opened = vi.fn();
    window.addEventListener('pulse-web-open-model-settings', opened);
    await act(async () => trigger.click());
    window.removeEventListener('pulse-web-open-model-settings', opened);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.chat-model-menu')).toBeNull();

    model = 'claude-opus';
    await act(async () => {
      window.dispatchEvent(new CustomEvent('pulse-web-model-changed'));
    });
    expect(trigger.textContent).toContain('claude-opus');
  });
});
