import { useEffect, useState } from 'react';
import { useI18n } from '../../../../i18n';
import { ModelSwitcher } from '../ModelSwitcher';

const AUTO_SELECTION = { mode: 'auto' } as const;
const noSelection = async () => undefined;
const openWebModelSettings = () => window.dispatchEvent(new CustomEvent('pulse-web-open-model-settings'));

/**
 * Web keeps one model setting per browser. It shows the desktop model switcher
 * with that model's name; a click opens the setting instead of a model menu.
 */
export const WebModelButton = ({ disabled }: { disabled?: boolean }) => {
  const { t } = useI18n();
  const [model, setModel] = useState('');

  useEffect(() => {
    let alive = true;
    const refresh = () => {
      void window.canvasWorkspace?.model
        .status()
        .then((result) => {
          if (alive) setModel(result.ok ? (result.status?.resolvedModel ?? '') : '');
        })
        .catch(() => undefined);
    };
    refresh();
    window.addEventListener('pulse-web-model-changed', refresh);
    return () => {
      alive = false;
      window.removeEventListener('pulse-web-model-changed', refresh);
    };
  }, []);

  return (
    <ModelSwitcher
      selection={AUTO_SELECTION}
      label={model || t('models.auto')}
      disabled={disabled}
      settingsOnly
      onSelectModel={noSelection}
      onOpenSettings={openWebModelSettings}
    />
  );
};
