/**
 * @file index.ts
 * @description Public entry of @noxio/core: the kernel (event bus, settings).
 * Services, infrastructure and wizard modules are still required by path
 * (e.g. '@noxio/core/dist/services/ollama') until they get typed interfaces.
 */

export { events, EventBus, noopEmit } from './kernel/events';
export type { CoreEventMap, CoreEventName, Emit } from './kernel/events';
export { setSettingsStore, getSettings, createMemoryStore } from './kernel/settings';
export type { SettingsStore } from './kernel/settings';
