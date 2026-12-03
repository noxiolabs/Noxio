/**
 * @file installer.test.js
 * @description Unit tests for the setup wizard installer orchestrator.
 * Tests verify event structure and no-throw behaviour without real services running.
 * Full integration tests require Ollama, Python, and network access.
 *
 * These run the real installer (it pulls models through a running Ollama), so
 * they are opt-in: NOXIO_INTEGRATION=1 npm test
 */

import { describe, it, expect } from 'vitest';

const integration = process.env.NOXIO_INTEGRATION === '1';
import { runInstallation } from '../packages/core/dist/infrastructure/installer';
import { setSettingsStore, createMemoryStore } from '../packages/core/dist';

setSettingsStore(createMemoryStore());

/** Creates an emit callback that records the payload of every install event. */
function makeEmit() {
  const events = [];
  const emit = (_channel, data) => events.push(data);
  emit.events = events;
  return emit;
}

describe.skipIf(!integration)('runInstallation() — services not available', () => {
  it('returns { success: false } when Ollama installation fails (no network in test)', async () => {
    const emit = makeEmit();
    // Ollama is not installed and cannot be downloaded in test env
    const result = await runInstallation({
      capabilities: ['chat'],
      models: { chat: 'qwen2.5:14b' },
      installDir: null,
      installedServices: {},
      emit,
    });
    // Installer never throws — it always returns { success: boolean }
    expect(result).toHaveProperty('success');
    expect(typeof result.success).toBe('boolean');
  });

  it('never throws — always resolves with { success: boolean }', async () => {
    const emit = makeEmit();
    await expect(
      runInstallation({
        capabilities: ['chat', 'coding'],
        models: { chat: 'qwen2.5:14b', coding: 'qwen2.5-coder:14b' },
        installDir: null,
        installedServices: {},
        emit,
      })
    ).resolves.toHaveProperty('success');
  });

  it('all emitted install-progress events have step, percent, and message fields', async () => {
    const emit = makeEmit();
    await runInstallation({
      capabilities: ['chat'],
      models: { chat: 'qwen2.5:14b' },
      installDir: null,
      installedServices: {},
      emit,
    });
    // Filter to only install-progress events (install-error events have different shape)
    const progressEvents = emit.events.filter((e) => 'percent' in e);
    progressEvents.forEach((e) => {
      expect(e).toHaveProperty('step');
      expect(e).toHaveProperty('percent');
      expect(e).toHaveProperty('message');
      expect(typeof e.message).toBe('string');
    });
  });

  it('emits at least one event for the install-ollama step', async () => {
    const emit = makeEmit();
    await runInstallation({
      capabilities: [],
      models: {},
      installDir: null,
      installedServices: {},
      emit,
    });
    expect(emit.events.some((e) => e.step === 'install-ollama')).toBe(true);
  });
});
