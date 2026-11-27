/**
 * @file ollama.ts
 * @description Ollama provider. Uses Ollama's native /api/chat (not its
 * OpenAI endpoint) because only the native API lets us turn thinking off and
 * set num_ctx / keep_alive per request. Translates OpenAI-format requests and
 * responses both ways, including tool calls.
 */

import {
  ChatCompletion, ChatMessage, ChatOptions, ChatRequest, ChunkAccumulator, ModelInfo, Provider,
  ProviderError, chunk, contentText, looksUncensored, newId,
} from './types';
import type { ModelConfig } from '../kernel/config';

export interface OllamaOptions {
  url: string;
  keepAlive?: string;
  numCtx?: number;
  models?: Record<string, ModelConfig>;
  id?: string;
}

interface OllamaMessage {
  role: string;
  content: string;
  images?: string[];
  tool_calls?: { function: { name: string; arguments: unknown } }[];
  tool_name?: string;
}

/** OpenAI messages → Ollama messages. Tool results get the tool's name, which Ollama wants. */
export function toOllamaMessages(messages: ChatMessage[]): OllamaMessage[] {
  const callNames = new Map<string, string>();
  return messages.map((m) => {
    const out: OllamaMessage = { role: m.role, content: contentText(m.content) };
    if (Array.isArray(m.content)) {
      const images = m.content
        .filter((p): p is { type: 'image_url'; image_url: { url: string } } => p.type === 'image_url')
        .map((p) => p.image_url.url)
        .filter((u) => u.startsWith('data:'))
        .map((u) => u.slice(u.indexOf(',') + 1));
      if (images.length) out.images = images;
    }
    if (m.tool_calls?.length) {
      out.tool_calls = m.tool_calls.map((tc) => {
        callNames.set(tc.id, tc.function.name);
        let args: unknown = {};
        try { args = tc.function.arguments ? JSON.parse(tc.function.arguments) : {}; } catch { args = {}; }
        return { function: { name: tc.function.name, arguments: args } };
      });
    }
    if (m.role === 'tool') {
      const name = m.name || (m.tool_call_id ? callNames.get(m.tool_call_id) : undefined);
      if (name) out.tool_name = name;
    }
    return out;
  });
}

export function createOllamaProvider(opts: OllamaOptions): Provider {
  const base = opts.url.replace(/\/$/, '');
  const id = opts.id ?? 'ollama';

  async function call(pathname: string, init?: RequestInit): Promise<Response> {
    try {
      return await fetch(base + pathname, init);
    } catch (err) {
      if ((err as Error).name === 'AbortError') throw err;
      throw new ProviderError(`Ollama is not reachable at ${base}`, 503, 'engine_unavailable');
    }
  }

  return {
    id,

    async listModels(): Promise<ModelInfo[]> {
      const res = await call('/api/tags', { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new ProviderError(`Ollama /api/tags returned HTTP ${res.status}`);
      const body = (await res.json()) as { models?: { name: string; size?: number }[] };
      return (body.models ?? []).map((m) => ({
        id: m.name,
        provider: id,
        sizeBytes: m.size,
        uncensored: opts.models?.[m.name]?.uncensored ?? looksUncensored(m.name),
      }));
    },

    async chat(req: ChatRequest, chatOpts: ChatOptions = {}): Promise<ChatCompletion> {
      const mc = opts.models?.[req.model] ?? opts.models?.[req.model.replace(/:latest$/, '')] ?? {};
      const options: Record<string, unknown> = {};
      if (req.temperature !== undefined) options.temperature = req.temperature;
      if (req.top_p !== undefined) options.top_p = req.top_p;
      if (req.max_tokens !== undefined) options.num_predict = req.max_tokens;
      if (req.seed !== undefined) options.seed = req.seed;
      if (req.stop !== undefined) options.stop = Array.isArray(req.stop) ? req.stop : [req.stop];
      const numCtx = mc.numCtx ?? opts.numCtx;
      if (numCtx) options.num_ctx = numCtx;

      let format: unknown;
      if (req.response_format?.type === 'json_object') format = 'json';
      if (req.response_format?.type === 'json_schema') format = req.response_format.json_schema?.schema ?? 'json';

      const body = {
        model: req.model,
        messages: toOllamaMessages(req.messages),
        stream: true,
        think: req.think ?? mc.think ?? false,
        ...(req.tools?.length ? { tools: req.tools } : {}),
        ...(format ? { format } : {}),
        ...(Object.keys(options).length ? { options } : {}),
        ...(opts.keepAlive ? { keep_alive: opts.keepAlive } : {}),
      };

      const res = await call('/api/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: chatOpts.signal,
      });
      if (!res.ok) {
        let msg = `Ollama returned HTTP ${res.status}`;
        try { msg = ((await res.json()) as { error?: string }).error || msg; } catch { /* keep default */ }
        if (res.status === 404) throw new ProviderError(msg, 404, 'model_not_found');
        throw new ProviderError(msg, res.status >= 500 ? 502 : 400);
      }

      const cid = newId();
      const acc = new ChunkAccumulator();
      const emit = (c: ReturnType<typeof chunk>) => { acc.add(c); chatOpts.onChunk?.(c); };
      emit(chunk(cid, req.model, { role: 'assistant' }));

      let toolIndex = 0;
      let sawTools = false;
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let obj: any;
          try { obj = JSON.parse(line); } catch { continue; }
          if (obj.error) throw new ProviderError(String(obj.error));
          const msg = obj.message ?? {};
          if (msg.thinking) emit(chunk(cid, req.model, { reasoning: msg.thinking }));
          if (msg.content) emit(chunk(cid, req.model, { content: msg.content }));
          for (const tc of msg.tool_calls ?? []) {
            sawTools = true;
            emit(chunk(cid, req.model, {
              tool_calls: [{
                index: toolIndex++,
                id: newId('call'),
                type: 'function',
                function: { name: tc.function?.name ?? '', arguments: JSON.stringify(tc.function?.arguments ?? {}) },
              }],
            }));
          }
          if (obj.done) {
            const finish = sawTools ? 'tool_calls' : obj.done_reason === 'length' ? 'length' : 'stop';
            const p = obj.prompt_eval_count ?? 0;
            const c = obj.eval_count ?? 0;
            emit(chunk(cid, req.model, {}, finish, { prompt_tokens: p, completion_tokens: c, total_tokens: p + c }));
          }
        }
      }
      return acc.result({ provider: id });
    },
  };
}
