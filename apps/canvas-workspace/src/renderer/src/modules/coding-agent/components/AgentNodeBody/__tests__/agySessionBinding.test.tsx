// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../../../../../i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, language: 'en' }),
}));

import { AgentRestart } from '../AgentRestart';

describe('AgentRestart AGY resume capability', () => {
  it('offers Resume session when AGY has a persisted cliSessionId and Restart session when unbound', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <AgentRestart
          agentType="agy"
          cwd="/Users/dev/project"
          cliSessionId="agy-conv-123"
          onRestart={vi.fn()}
          onEdit={vi.fn()}
        />,
      );
    });
    expect(container.textContent).toContain('agent.resumeSession');
    expect(container.textContent).toContain('agent.resumeWarning');

    await act(async () => {
      root.render(
        <AgentRestart
          agentType="agy"
          cwd="/Users/dev/project"
          onRestart={vi.fn()}
          onEdit={vi.fn()}
        />,
      );
    });
    expect(container.textContent).toContain('agent.restartSession');
    expect(container.textContent).toContain('agent.restartWarning');

    await act(async () => {
      root.unmount();
    });
  });
});
