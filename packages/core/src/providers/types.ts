/**
 * @file types.ts
 * @description The provider contract. Inside the core every chat is in the
 * OpenAI chat-completions format; each provider translates to and from its
 * engine (Ollama, an OpenAI-compatible server, the Claude Code CLI, a remote
 * node). Providers always stream: `chat()` calls `onChunk` for every chunk and
 * resolves with the assembled completion.
 */

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | ContentPart[] | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface ToolDef {
  type: 'function';
  function: { name: string; description?: string; parameters?: Record<string, unknown> };
}

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolDef[];
  tool_choice?: unknown;
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  seed?: number;
  stop?: string | string[];
  response_format?: { type: 'text' | 'json_object' | 'json_schema'; json_schema?: { schema?: unknown } };
  stream?: boolean;
  /** Noxio extension: Ollama thinking on/off for this request. */
  think?: boolean;
}

export interface ChunkDelta {
  role?: 'assistant';
  content?: string;
  /** Noxio extension (same name as several OpenAI-compatible servers): thinking text. */
  reasoning?: string;
  tool_calls?: { index: number; id?: string; type?: 'function'; function?: { name?: string; arguments?: string } }[];
}

export interface ChatChunk {
  id: string;
  object: 'chat.completion.chunk';
  created: number;
  model: string;
  choices: { index: number; delta: ChunkDelta; finish_reason: FinishReason | null }[];
  usage?: Usage;
}

export type FinishReason = 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'error';

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface ChatCompletion {
  id: string;
  object: 'chat.completion';
  created: number;
  model: string;
  choices: { index: number; message: ChatMessage & { reasoning?: string }; finish_reason: FinishReason }[];
  usage?: Usage;
  /** Noxio extension: which provider/node answered, and why (e.g. a fallback). */
  noxio?: { provider: string; node?: string; note?: string; task?: import('../tasks/runner').TaskResult };
}

export interface ModelInfo {
  id: string;
  provider: string;
  /** Node the model lives on, when it's remote. */
  node?: string;
  sizeBytes?: number;
  uncensored?: boolean;
}

export interface ProviderStatus {
  state: 'available' | 'limited' | 'unavailable';
  /** When a limited provider is expected back (ms since epoch). */
  until?: number;
  detail?: string;
}

export interface ChatOptions {
  signal?: AbortSignal;
  onChunk?: (chunk: ChatChunk) => void;
  /** Set by the job runner for work nobody is waiting on interactively. */
  background?: boolean;
}

export interface Provider {
  id: string;
  listModels(): Promise<ModelInfo[]>;
  /** True if this provider serves the model id (without listing everything). */
  handles?(model: string): boolean;
  chat(req: ChatRequest, opts?: ChatOptions): Promise<ChatCompletion>;
  status?(): ProviderStatus;
}

/** A provider-side failure with an HTTP-ish status for API responses. */
export class ProviderError extends Error {
  constructor(message: string, public status = 502, public code = 'provider_error', public retryAfterMs?: number) {
    super(message);
  }
}

// ─── Stream assembly ──────────────────────────────────────────────────────────

let counter = 0;
export function newId(prefix = 'chatcmpl'): string {
  counter = (counter + 1) % 1e6;
  return `${prefix}-${Date.now().toString(36)}${counter.toString(36)}`;
}

/** Folds streamed chunks into one completion (content, reasoning, tool calls by index). */
export class ChunkAccumulator {
  private content = '';
  private reasoning = '';
  private calls = new Map<number, ToolCall>();
  private finish: FinishReason | null = null;
  usage?: Usage;
  id = '';
  model = '';
  created = Math.floor(Date.now() / 1000);

  add(chunk: ChatChunk): void {
    if (!this.id) this.id = chunk.id;
    if (!this.model) this.model = chunk.model;
    if (chunk.usage) this.usage = chunk.usage;
    for (const choice of chunk.choices ?? []) {
      const d = choice.delta ?? {};
      if (d.content) this.content += d.content;
      if (d.reasoning) this.reasoning += d.reasoning;
      for (const tc of d.tool_calls ?? []) {
        const cur = this.calls.get(tc.index) ?? { id: '', type: 'function' as const, function: { name: '', arguments: '' } };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.function.name += tc.function.name;
        if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
        this.calls.set(tc.index, cur);
      }
      if (choice.finish_reason) this.finish = choice.finish_reason;
    }
  }

  get text(): string {
    return this.content;
  }

  result(extra?: ChatCompletion['noxio']): ChatCompletion {
    const tool_calls = [...this.calls.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => ({ ...c, id: c.id || newId('call') }));
    const message: ChatMessage & { reasoning?: string } = { role: 'assistant', content: this.content };
    if (tool_calls.length) message.tool_calls = tool_calls;
    if (this.reasoning) message.reasoning = this.reasoning;
    return {
      id: this.id || newId(),
      object: 'chat.completion',
      created: this.created,
      model: this.model,
      choices: [{ index: 0, message, finish_reason: this.finish ?? (tool_calls.length ? 'tool_calls' : 'stop') }],
      ...(this.usage ? { usage: this.usage } : {}),
      ...(extra ? { noxio: extra } : {}),
    };
  }
}

/** Builds one stream chunk. */
export function chunk(id: string, model: string, delta: ChunkDelta, finish: FinishReason | null = null, usage?: Usage): ChatChunk {
  return {
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  };
}

/** Text of a message's content, whatever its shape. */
export function contentText(content: ChatMessage['content']): string {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  return content.filter((p): p is { type: 'text'; text: string } => p.type === 'text').map((p) => p.text).join('\n');
}

/** Models whose name says they're uncensored builds, plus anything marked in config. */
export function looksUncensored(model: string): boolean {
  return /abliterat|heretic|uncensored|unfiltered/i.test(model);
}
