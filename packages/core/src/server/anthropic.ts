/**
 * @file anthropic.ts
 * @description The Anthropic Messages format (POST /v1/messages) on top of the
 * core's OpenAI-format chat, so tools that speak it (Claude Code with
 * ANTHROPIC_BASE_URL, the Anthropic SDKs) can use local and PC models:
 *
 *   ANTHROPIC_BASE_URL=http://127.0.0.1:11200 ANTHROPIC_AUTH_TOKEN=<noxio token> \
 *   ANTHROPIC_MODEL=qwen3.5-35b-heretic@xwin ANTHROPIC_DEFAULT_HAIKU_MODEL=orchestrator claude
 *
 * Translates requests (system, text/image/tool_use/tool_result blocks, tools,
 * tool_choice) and responses (whole messages, or the event stream). Thinking
 * blocks from the client are dropped (local models can't verify signatures).
 */

import type { ChatChunk, ChatCompletion, ChatMessage, ChatRequest, ContentPart, FinishReason, ToolDef } from '../providers/types';
import { newId } from '../providers/types';

type Block =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } | { type: 'url'; url: string } }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; tool_use_id: string; content?: string | Block[]; is_error?: boolean }
  | { type: string; [k: string]: unknown };

export interface MessagesRequest {
  model: string;
  system?: string | Block[];
  /** Claude Code also sends role 'system' messages inside the conversation. */
  messages: { role: 'user' | 'assistant' | 'system'; content: string | Block[] }[];
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  stop_sequences?: string[];
  stream?: boolean;
  tools?: { name: string; description?: string; input_schema?: Record<string, unknown>; type?: string }[];
  tool_choice?: { type: 'auto' | 'any' | 'tool' | 'none'; name?: string };
}

export class AnthropicRequestError extends Error {}

const textOf = (c: string | Block[] | undefined): string =>
  typeof c === 'string' ? c : (c ?? []).filter((b) => b.type === 'text').map((b) => (b as { text: string }).text).join('\n');

function imagePart(b: Extract<Block, { type: 'image' }>): ContentPart | null {
  const s = b.source as any;
  if (s?.type === 'base64') return { type: 'image_url', image_url: { url: `data:${s.media_type};base64,${s.data}` } };
  if (s?.type === 'url') return { type: 'image_url', image_url: { url: s.url } };
  return null;
}

/** Anthropic request → the core's OpenAI-format request. */
export function toChatRequestFromMessages(body: MessagesRequest): ChatRequest {
  if (!body || typeof body.model !== 'string') throw new AnthropicRequestError('model is required');
  if (!Array.isArray(body.messages)) throw new AnthropicRequestError('messages is required');
  const messages: ChatMessage[] = [];
  // Many chat templates (Qwen, Gemma) allow one system message, first. Fold every system text into it.
  const systemParts = [textOf(body.system as any)];

  for (const m of body.messages) {
    if (m.role === 'system') { systemParts.push(textOf(m.content)); continue; }
    if (typeof m.content === 'string') { messages.push({ role: m.role, content: m.content }); continue; }
    const blocks = m.content ?? [];
    if (m.role === 'assistant') {
      const text = blocks.filter((b) => b.type === 'text').map((b) => (b as any).text).join('');
      const calls = blocks.filter((b) => b.type === 'tool_use').map((b: any) => ({
        id: b.id, type: 'function' as const, function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
      }));
      messages.push({ role: 'assistant', content: text || null, ...(calls.length ? { tool_calls: calls } : {}) });
      continue;
    }
    // user: tool results become tool messages (first, in order), the rest one user message.
    for (const b of blocks) {
      if (b.type !== 'tool_result') continue;
      const r = b as Extract<Block, { type: 'tool_result' }>;
      const content = typeof r.content === 'string' ? r.content : textOf(r.content);
      messages.push({ role: 'tool', tool_call_id: r.tool_use_id, content: r.is_error ? `error: ${content}` : content });
    }
    const parts: ContentPart[] = [];
    for (const b of blocks) {
      if (b.type === 'text') parts.push({ type: 'text', text: (b as any).text });
      else if (b.type === 'image') { const p = imagePart(b as any); if (p) parts.push(p); }
      else if (b.type === 'document' && (b as any).source?.type === 'text') parts.push({ type: 'text', text: (b as any).source.data });
    }
    if (parts.length) messages.push({ role: 'user', content: parts.every((p) => p.type === 'text') ? parts.map((p) => (p as any).text).join('\n') : parts });
  }

  const system = systemParts.filter((t) => t && t.trim()).join('\n\n');
  if (system) messages.unshift({ role: 'system', content: system });

  const tools: ToolDef[] | undefined = body.tools?.filter((t) => !t.type || t.type === 'custom').map((t) => ({
    type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema ?? { type: 'object', properties: {} } },
  }));
  let tool_choice: unknown;
  if (body.tool_choice?.type === 'any') tool_choice = 'required';
  else if (body.tool_choice?.type === 'none') tool_choice = 'none';
  else if (body.tool_choice?.type === 'tool') tool_choice = { type: 'function', function: { name: body.tool_choice.name } };

  return {
    model: body.model,
    messages,
    ...(tools?.length ? { tools } : {}),
    ...(tool_choice ? { tool_choice } : {}),
    ...(body.max_tokens ? { max_tokens: body.max_tokens } : {}),
    ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
    ...(body.top_p !== undefined ? { top_p: body.top_p } : {}),
    ...(body.stop_sequences?.length ? { stop: body.stop_sequences } : {}),
  };
}

const STOP: Record<FinishReason, string> = { stop: 'end_turn', length: 'max_tokens', tool_calls: 'tool_use', content_filter: 'refusal', error: 'end_turn' };

function parseArgs(s: string): unknown {
  try { return s ? JSON.parse(s) : {}; } catch { return { _raw: s }; }
}

/** A finished completion → an Anthropic message. */
export function toAnthropicMessage(c: ChatCompletion, model: string): Record<string, unknown> {
  const msg = c.choices?.[0]?.message;
  const content: unknown[] = [];
  const text = typeof msg?.content === 'string' ? msg.content : '';
  if (text) content.push({ type: 'text', text });
  for (const t of msg?.tool_calls ?? []) content.push({ type: 'tool_use', id: t.id || newId('toolu'), name: t.function.name, input: parseArgs(t.function.arguments) });
  const finish = c.choices?.[0]?.finish_reason ?? 'stop';
  return {
    id: `msg_${c.id ?? newId('msg')}`,
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: msg?.tool_calls?.length ? 'tool_use' : STOP[finish] ?? 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: c.usage?.prompt_tokens ?? 0, output_tokens: c.usage?.completion_tokens ?? 0 },
  };
}

/**
 * Turns the core's OpenAI-format chunks into Anthropic stream events.
 * `send(event, data)` writes one SSE event.
 */
export class AnthropicStream {
  private index = -1;
  private open: 'text' | 'tool' | null = null;
  private toolIndex = new Map<number, number>();
  private started = false;
  private finish: FinishReason = 'stop';
  private sawTool = false;
  private usage = { input_tokens: 0, output_tokens: 0 };

  constructor(private model: string, private send: (event: string, data: unknown) => void, private id = `msg_${newId('msg')}`) {}

  start(): void {
    if (this.started) return;
    this.started = true;
    this.send('message_start', {
      type: 'message_start',
      message: { id: this.id, type: 'message', role: 'assistant', model: this.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
    });
  }

  private close(): void {
    if (this.open) this.send('content_block_stop', { type: 'content_block_stop', index: this.index });
    this.open = null;
  }

  chunk(c: ChatChunk): void {
    this.start();
    const ch = c.choices?.[0];
    if (c.usage) this.usage = { input_tokens: c.usage.prompt_tokens, output_tokens: c.usage.completion_tokens };
    if (!ch) return;
    const d = ch.delta ?? {};
    if (d.content) {
      if (this.open !== 'text') {
        this.close();
        this.index++;
        this.open = 'text';
        this.send('content_block_start', { type: 'content_block_start', index: this.index, content_block: { type: 'text', text: '' } });
      }
      this.send('content_block_delta', { type: 'content_block_delta', index: this.index, delta: { type: 'text_delta', text: d.content } });
    }
    for (const t of d.tool_calls ?? []) {
      if (!this.toolIndex.has(t.index)) {
        this.close();
        this.index++;
        this.toolIndex.set(t.index, this.index);
        this.open = 'tool';
        this.sawTool = true;
        this.send('content_block_start', { type: 'content_block_start', index: this.index, content_block: { type: 'tool_use', id: t.id || newId('toolu'), name: t.function?.name ?? '', input: {} } });
      }
      if (t.function?.arguments) {
        this.send('content_block_delta', { type: 'content_block_delta', index: this.toolIndex.get(t.index), delta: { type: 'input_json_delta', partial_json: t.function.arguments } });
      }
    }
    if (ch.finish_reason) this.finish = ch.finish_reason;
  }

  end(): void {
    this.start();
    this.close();
    this.send('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: this.sawTool ? 'tool_use' : STOP[this.finish] ?? 'end_turn', stop_sequence: null },
      usage: { output_tokens: this.usage.output_tokens },
    });
    this.send('message_stop', { type: 'message_stop' });
  }

  error(message: string): void {
    this.send('error', { type: 'error', error: { type: 'api_error', message } });
  }
}

/** Rough token count for /v1/messages/count_tokens (≈4 characters per token). */
export function estimateTokens(body: MessagesRequest): number {
  const chars = JSON.stringify(body.system ?? '').length + JSON.stringify(body.messages ?? []).length + JSON.stringify(body.tools ?? []).length;
  return Math.ceil(chars / 4);
}
