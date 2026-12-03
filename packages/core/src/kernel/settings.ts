/**
 * @file settings.ts
 * @description Where core modules read and write persisted settings. The core
 * does not pick a storage backend: the host injects one at startup (the
 * Electron app passes its electron-store instance; a headless server will pass
 * a JSON-file store). Keys use dot paths, e.g. 'settings.installDir'.
 */

export interface SettingsStore {
  get(key: string, defaultValue?: unknown): any;
  set(key: string, value: unknown): void;
  has(key: string): boolean;
}

let current: SettingsStore | null = null;

/** Called once by the host before any core module touches settings. */
export function setSettingsStore(store: SettingsStore): void {
  current = store;
}

/** Returns the injected store. Throws if the host never set one. */
export function getSettings(): SettingsStore {
  if (!current) {
    throw new Error('settings store not configured: the host must call setSettingsStore() at startup');
  }
  return current;
}

/** An in-memory store with dot-path keys. For tests and throwaway hosts. */
export function createMemoryStore(initial: Record<string, unknown> = {}): SettingsStore {
  const data: Record<string, any> = structuredClone(initial);
  const missing = Symbol('missing');
  const store: SettingsStore = {
    get(key, defaultValue) {
      let node: any = data;
      for (const part of key.split('.')) {
        if (node == null || typeof node !== 'object' || !(part in node)) return defaultValue;
        node = node[part];
      }
      return node;
    },
    set(key, value) {
      const parts = key.split('.');
      let node: any = data;
      for (const part of parts.slice(0, -1)) {
        if (node[part] == null || typeof node[part] !== 'object') node[part] = {};
        node = node[part];
      }
      node[parts[parts.length - 1]] = value;
    },
    has(key) {
      return store.get(key, missing) !== missing;
    },
  };
  return store;
}
