/**
 * @file file-store.ts
 * @description A SettingsStore backed by one JSON file, for headless hosts.
 * Same dot-path keys as electron-store. Every write goes to a temp file first
 * and is renamed into place, so a crash never leaves half a file.
 */

import fs from 'fs';
import path from 'path';
import type { SettingsStore } from './settings';

export function createFileStore(file: string): SettingsStore {
  let data: Record<string, any> = {};
  if (fs.existsSync(file)) {
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    } catch {
      // Keep the broken file for inspection and start empty rather than refusing to boot.
      fs.renameSync(file, `${file}.broken-${Date.now()}`);
    }
  }
  const missing = Symbol('missing');

  function save(): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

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
      save();
    },
    has(key) {
      return store.get(key, missing) !== missing;
    },
  };
  return store;
}
