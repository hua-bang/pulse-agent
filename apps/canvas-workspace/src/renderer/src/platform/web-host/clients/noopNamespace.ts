/**
 * Creates a safe Web Host fallback namespace proxy where `on*` methods return
 * an unsubscribe no-op and async methods return `{ ok: false, error }`.
 */
export function createNoopNamespace<T extends object>(overrides: Partial<T> = {}): T {
  return new Proxy(overrides as Record<string, unknown>, {
    get(target, prop) {
      if (prop in target) return target[prop as string];
      const name = String(prop);
      if (name === 'then') return undefined;
      if (name.startsWith('on')) {
        return () => () => {};
      }
      return async () => ({ ok: false, error: `Not available in Web mode (${name})` });
    },
  }) as T;
}
