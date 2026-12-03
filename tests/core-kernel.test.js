/**
 * @file core-kernel.test.js
 * @description Tests for the @noxio/core kernel: the event bus and the settings
 * store, plus a check that every core module loads without Electron.
 */

import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { EventBus, createMemoryStore, getSettings, setSettingsStore } from '../packages/core/dist';

const require = createRequire(import.meta.url);
const CORE_DIST = path.join(__dirname, '../packages/core/dist');

describe('EventBus', () => {
  it('delivers an event to channel listeners and to onAny listeners', () => {
    const bus = new EventBus();
    const one = [];
    const any = [];
    bus.on('mode-ready', (mode) => one.push(mode));
    bus.onAny((channel, payload) => any.push([channel, payload]));

    bus.emit('mode-ready', 'image');

    expect(one).toEqual(['image']);
    expect(any).toEqual([['mode-ready', 'image']]);
  });

  it('stops delivering after unsubscribe', () => {
    const bus = new EventBus();
    const got = [];
    const off = bus.on('vram-update', (p) => got.push(p));
    off();
    bus.emit('vram-update', { usedGB: 1 });
    expect(got).toEqual([]);
  });

  it('keeps delivering when one listener throws', () => {
    const bus = new EventBus();
    const got = [];
    const origError = console.error;
    console.error = () => {};
    try {
      bus.onAny(() => { throw new Error('bad listener'); });
      bus.onAny((channel) => got.push(channel));
      expect(() => bus.emit('service-status', { service: 'ollama', status: 'running' })).not.toThrow();
    } finally {
      console.error = origError;
    }
    expect(got).toEqual(['service-status']);
  });
});

describe('settings store', () => {
  it('reads and writes dot paths, with defaults and has()', () => {
    const store = createMemoryStore({ settings: { installDir: 'E:\\Noxio' } });
    expect(store.get('settings.installDir')).toBe('E:\\Noxio');
    expect(store.get('settings.hfToken', null)).toBeNull();
    expect(store.has('settings.hfToken')).toBe(false);

    store.set('settings.servicePaths.comfyui', 'run.bat');
    expect(store.get('settings.servicePaths')).toEqual({ comfyui: 'run.bat' });
    expect(store.has('settings.servicePaths.comfyui')).toBe(true);
  });

  it('getSettings() returns the store the host injected', () => {
    const store = createMemoryStore();
    setSettingsStore(store);
    expect(getSettings()).toBe(store);
  });
});

describe('config file', () => {
  it('reads a config.json saved with a UTF-8 BOM (Windows PowerShell, Notepad)', async () => {
    const { loadConfig } = await import('../packages/core/dist/kernel/config');
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'nx-cfg-'));
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, '﻿' + JSON.stringify({ nodeId: 'xwin', token: 'a-token-of-enough-length' }));
    const { config } = loadConfig(file);
    expect(config.nodeId).toBe('xwin');
    expect(config.server.port).toBe(11200);
  });
});

describe('core is headless', () => {
  it('every core module loads in plain Node, without Electron', () => {
    const files = fs.readdirSync(CORE_DIST, { recursive: true })
      .filter((f) => f.endsWith('.js'))
      .map((f) => path.join(CORE_DIST, f));
    expect(files.length).toBeGreaterThan(20);
    for (const file of files) {
      expect(() => require(file), file).not.toThrow();
    }
    expect(Object.keys(require.cache).some((k) => k.includes(`${path.sep}electron${path.sep}`))).toBe(false);
  });
});
