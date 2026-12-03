/**
 * @file registry.ts
 * @description Holds the local providers and resolves a model id to where it
 * runs. Model ids:
 *   - `<model>`          a model on this machine (Ollama, or `<provider>/<model>`)
 *   - `claude`, `claude/<model>`   Claude through the subscription CLI
 *   - `<model>@<node>`   a model on a remote node, e.g. `qwen3.5-35b@xwin`
 *   - `noxio`            the orchestrator agent (chat model + tools)
 */

import type { ModelInfo, Provider } from './types';
import { ProviderError } from './types';

export type Resolved =
  | { kind: 'local'; provider: Provider; model: string }
  | { kind: 'node'; node: string; model: string }
  | { kind: 'agent' };

const CACHE_MS = 30_000;

export class ProviderRegistry {
  private providers: Provider[] = [];
  private cache = new Map<string, { at: number; models: ModelInfo[] }>();

  add(p: Provider): void {
    if (this.providers.some((x) => x.id === p.id)) throw new Error(`provider '${p.id}' is already registered`);
    this.providers.push(p);
  }

  get(id: string): Provider | undefined {
    return this.providers.find((p) => p.id === id);
  }

  list(): Provider[] {
    return [...this.providers];
  }

  /** Models of one provider, cached for 30s. A provider that's down lists nothing. */
  async modelsOf(p: Provider, fresh = false): Promise<ModelInfo[]> {
    const hit = this.cache.get(p.id);
    if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return hit.models;
    try {
      const models = await p.listModels();
      this.cache.set(p.id, { at: Date.now(), models });
      return models;
    } catch {
      return hit?.models ?? [];
    }
  }

  async allModels(): Promise<ModelInfo[]> {
    const lists = await Promise.all(this.providers.map((p) => this.modelsOf(p)));
    return lists.flat();
  }

  async resolve(model: string, nodeIds: string[] = []): Promise<Resolved> {
    if (!model) throw new ProviderError('model is required', 400, 'invalid_request');
    if (model === 'noxio') return { kind: 'agent' };

    const at = model.lastIndexOf('@');
    if (at > 0) {
      const node = model.slice(at + 1);
      if (!nodeIds.includes(node)) throw new ProviderError(`unknown node '${node}' (known: ${nodeIds.join(', ') || 'none'})`, 404, 'model_not_found');
      return { kind: 'node', node, model: model.slice(0, at) };
    }

    const claimed = this.providers.find((p) => p.handles?.(model));
    if (claimed) return { kind: 'local', provider: claimed, model };

    for (const p of this.providers.filter((x) => !x.handles)) {
      const models = await this.modelsOf(p);
      const hit = models.find((m) => m.id === model || m.id === `${model}:latest`);
      if (hit) return { kind: 'local', provider: p, model: hit.id };
    }
    // Not listed: maybe pulled seconds ago. Refresh once before giving up.
    for (const p of this.providers.filter((x) => !x.handles)) {
      const models = await this.modelsOf(p, true);
      const hit = models.find((m) => m.id === model || m.id === `${model}:latest`);
      if (hit) return { kind: 'local', provider: p, model: hit.id };
    }
    throw new ProviderError(`model '${model}' not found on this machine`, 404, 'model_not_found');
  }
}
