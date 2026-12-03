/**
 * @file openai-compat.ts
 * @description Any OpenAI-compatible chat server (LM Studio, llama.cpp,
 * vLLM, NVIDIA NIM...). Its models appear as `<id>/<model>`.
 */

import { ChatCompletion, ChatOptions, ChatRequest, ChunkAccumulator, ModelInfo, Provider, ProviderError, looksUncensored } from './types';
import { readSse } from './sse';

export interface OpenAICompatOptions {
  id: string;
  url: string;
  apiKey?: string;
}

export function createOpenAICompatProvider(opts: OpenAICompatOptions): Provider {
  const base = opts.url.replace(/\/$/, '').replace(/\/v1$/, '');
  const prefix = `${opts.id}/`;
  const headers = (): Record<string, string> => ({
    'content-type': 'application/json',
    ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}),
  });

  async function call(pathname: string, init: RequestInit): Promise<Response> {
    try {
      return await fetch(base + pathname, { ...init, headers: headers() });
    } catch (err) {
      if ((err as Error).name === 'AbortError') throw err;
      throw new ProviderError(`${opts.id} is not reachable at ${base}`, 503, 'engine_unavailable');
    }
  }

  return {
    id: opts.id,
    handles: (model) => model.startsWith(prefix),

    async listModels(): Promise<ModelInfo[]> {
      const res = await call('/v1/models', { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new ProviderError(`${opts.id} /v1/models returned HTTP ${res.status}`);
      const body = (await res.json()) as { data?: { id: string }[] };
      return (body.data ?? []).map((m) => ({ id: prefix + m.id, provider: opts.id, uncensored: looksUncensored(m.id) }));
    },

    async chat(req: ChatRequest, chatOpts: ChatOptions = {}): Promise<ChatCompletion> {
      const { think: _think, ...rest } = req;
      const body = { ...rest, model: req.model.slice(prefix.length), stream: true, stream_options: { include_usage: true } };
      const res = await call('/v1/chat/completions', { method: 'POST', body: JSON.stringify(body), signal: chatOpts.signal });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new ProviderError(`${opts.id} returned HTTP ${res.status}: ${text.slice(0, 300)}`, res.status === 404 ? 404 : 502);
      }
      const acc = new ChunkAccumulator();
      for await (const c of readSse(res.body!)) {
        c.model = req.model;
        acc.add(c);
        chatOpts.onChunk?.(c);
      }
      return acc.result({ provider: opts.id });
    },
  };
}
