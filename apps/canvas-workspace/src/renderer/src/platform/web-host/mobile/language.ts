// Match I18nProvider's startup preference without loading React or its message catalogs.
export function getInitialLanguage(): 'en' | 'zh' {
  if (typeof window === 'undefined') return 'en';
  try {
    const stored = window.localStorage.getItem('pulse-canvas.language');
    if (stored === 'en' || stored === 'zh') return stored;
  } catch {
    // Private browsing can deny access to storage.
  }
  return window.navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}
