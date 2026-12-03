/**
 * @file loader.ts
 * @description Plugins extend the core without changing it. A plugin is a
 * CommonJS (or transpiled) module exporting `{ name, activate(ctx) }`. It can
 * add providers (engines), power controllers (how a machine boots/switches),
 * orchestrator tools, and HTTP routes under /plugins/<name>/.
 *
 * Plugins run with the core's full permissions, so only load code you trust.
 * A plugin that throws while loading is skipped and reported; the core still starts.
 */

import path from 'path';
import type { NoxioConfig } from '../kernel/config';
import type { Provider } from '../providers/types';
import type { PowerController } from '../nodes/power';
import type { Handler } from '../server/http';
import type { AgentTool } from '../agent/tools';

export interface PluginContext {
  name: string;
  config: NoxioConfig;
  home: string;
  options: Record<string, unknown>;
  log: (msg: string) => void;
  registerProvider(p: Provider): void;
  registerPowerController(pc: PowerController): void;
  registerTool(tool: AgentTool): void;
  /** Mounted at /plugins/<plugin name><path>; token required. */
  registerRoute(method: string, path: string, handler: Handler): void;
}

export interface NoxioPlugin {
  name: string;
  activate(ctx: PluginContext): void | Promise<void>;
  deactivate?(): void | Promise<void>;
}

export interface PluginHost {
  providers: Provider[];
  powerControllers: PowerController[];
  tools: AgentTool[];
  routes: { method: string; path: string; handler: Handler }[];
  loaded: { name: string; path: string }[];
  failed: { path: string; error: string }[];
  plugins: NoxioPlugin[];
}

export async function loadPlugins(config: NoxioConfig, home: string, log: (m: string) => void, configDir = home): Promise<PluginHost> {
  const host: PluginHost = { providers: [], powerControllers: [], tools: [], routes: [], loaded: [], failed: [], plugins: [] };
  for (const entry of config.plugins) {
    const spec = typeof entry === 'string' ? { path: entry, options: {} } : { options: {}, ...entry };
    const full = path.resolve(configDir, spec.path);
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const mod = require(full);
      const plugin: NoxioPlugin = mod?.default ?? mod;
      if (!plugin || typeof plugin.activate !== 'function' || !plugin.name) throw new Error('module must export { name, activate(ctx) }');
      if (!/^[a-z0-9][a-z0-9-]*$/.test(plugin.name)) throw new Error(`plugin name '${plugin.name}' must be lowercase letters, digits and dashes`);
      const plog = (m: string) => log(`[${plugin.name}] ${m}`);
      await plugin.activate({
        name: plugin.name,
        config,
        home,
        options: spec.options ?? {},
        log: plog,
        registerProvider: (p) => host.providers.push(p),
        registerPowerController: (pc) => host.powerControllers.push(pc),
        registerTool: (t) => host.tools.push(t),
        registerRoute: (method, p, handler) => host.routes.push({ method, path: `/plugins/${plugin.name}${p.startsWith('/') ? p : `/${p}`}`, handler }),
      });
      host.plugins.push(plugin);
      host.loaded.push({ name: plugin.name, path: full });
      log(`plugin loaded: ${plugin.name} (${full})`);
    } catch (err) {
      host.failed.push({ path: full, error: (err as Error).message });
      log(`plugin failed to load: ${full}: ${(err as Error).message}`);
    }
  }
  return host;
}
