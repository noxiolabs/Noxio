/**
 * @file index.ts
 * @description Public entry of @noxio/core: the kernel (event bus, settings)
 * and the types a plugin builds against. The legacy services, infrastructure
 * and wizard modules are still required by path (e.g.
 * '@noxio/core/dist/services/ollama') by the Electron app.
 */

export { events, EventBus, noopEmit } from './kernel/events';
export type { CoreEventMap, CoreEventName, Emit } from './kernel/events';
export { setSettingsStore, getSettings, createMemoryStore } from './kernel/settings';
export type { SettingsStore } from './kernel/settings';
export { loadConfig, defaultConfig, noxioHome } from './kernel/config';
export type { NoxioConfig, NodeConfig, SlotConfig, ModelConfig } from './kernel/config';

// Plugin API
export type { NoxioPlugin, PluginContext } from './plugins/loader';
export type { PowerController, PowerState } from './nodes/power';
export type { AgentTool, AgentToolContext } from './agent/tools';
export type {
  Provider, ProviderStatus, ChatRequest, ChatChunk, ChatCompletion, ChatMessage, ChatOptions, ModelInfo, ToolDef,
} from './providers/types';
export { ProviderError, ChunkAccumulator, chunk, newId } from './providers/types';

// Running the core in-process (the desktop app, tests)
export { createCore } from './server/app';
export type { Core, CoreOptions } from './server/app';
