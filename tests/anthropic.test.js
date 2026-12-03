/**
 * @file anthropic.test.js
 * @description Anthropic Messages ⇄ OpenAI chat translation: requests with
 * system, images, tool use and tool results; whole responses; and the event
 * stream (text, then a tool call, with the right stop reason).
 */

import { describe, it, expect } from 'vitest';
import { toChatRequestFromMessages, toAnthropicMessage, AnthropicStream } from '../packages/core/dist/server/anthropic';

describe('request', () => {
  it('translates system, text, images, tool_use and tool_result', () => {
    const r = toChatRequestFromMessages({
      model: 'qwen@xwin',
      system: [{ type: 'text', text: 'be brief' }],
      max_tokens: 100,
      stop_sequences: ['END'],
      tools: [{ name: 'Read', description: 'read a file', input_schema: { type: 'object', properties: { path: { type: 'string' } } } }],
      tool_choice: { type: 'any' },
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } }] },
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm', signature: 'x' }, { type: 'text', text: 'reading' }, { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { path: 'a.txt' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'hello' }] }, { type: 'text', text: 'now?' }] },
        { role: 'user', content: 'plain' },
      ],
    });
    expect(r.messages[0]).toEqual({ role: 'system', content: 'be brief' });
    expect(r.messages[1].content[1]).toEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } });
    expect(r.messages[2]).toEqual({ role: 'assistant', content: 'reading', tool_calls: [{ id: 'toolu_1', type: 'function', function: { name: 'Read', arguments: '{"path":"a.txt"}' } }] });
    expect(r.messages[3]).toEqual({ role: 'tool', tool_call_id: 'toolu_1', content: 'hello' });
    expect(r.messages[4]).toEqual({ role: 'user', content: 'now?' });
    expect(r.messages[5]).toEqual({ role: 'user', content: 'plain' });
    expect(r.tools[0].function.parameters.properties.path.type).toBe('string');
    expect(r.tool_choice).toBe('required');
    expect(r.max_tokens).toBe(100);
    expect(r.stop).toEqual(['END']);
  });

  it('folds system messages inside the conversation into the one leading system message', () => {
    const r = toChatRequestFromMessages({ model: 'm', system: [{ type: 'text', text: 'A' }], messages: [
      { role: 'user', content: 'hi' }, { role: 'system', content: [{ type: 'text', text: 'B' }] }, { role: 'user', content: 'again' },
    ] });
    expect(r.messages.map((m) => m.role)).toEqual(['system', 'user', 'user']);
    expect(r.messages[0].content).toBe('A\n\nB');
  });

  it('marks failed tool results', () => {
    const r = toChatRequestFromMessages({ model: 'm', messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'nope', is_error: true }] }] });
    expect(r.messages[0]).toEqual({ role: 'tool', tool_call_id: 't', content: 'error: nope' });
  });

  it('rejects a request without messages', () => {
    expect(() => toChatRequestFromMessages({ model: 'm' })).toThrow(/messages/);
  });
});

describe('response', () => {
  it('builds a message with text and tool_use', () => {
    const m = toAnthropicMessage({
      id: 'x', object: 'chat.completion', created: 0, model: 'q',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '{"path":"a"}' } }] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
    }, 'qwen@xwin');
    expect(m.content).toEqual([{ type: 'text', text: 'ok' }, { type: 'tool_use', id: 'c1', name: 'Read', input: { path: 'a' } }]);
    expect(m.stop_reason).toBe('tool_use');
    expect(m.usage).toEqual({ input_tokens: 5, output_tokens: 3 });
    expect(m.model).toBe('qwen@xwin');
  });

  it('streams text then a tool call as separate blocks', () => {
    const ev = [];
    const s = new AnthropicStream('m', (event, data) => ev.push([event, data]));
    const c = (delta, finish = null) => ({ id: 'x', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] });
    s.chunk(c({ content: 'Hel' }));
    s.chunk(c({ content: 'lo' }));
    s.chunk(c({ tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'Read', arguments: '{"pa' } }] }));
    s.chunk(c({ tool_calls: [{ index: 0, function: { arguments: 'th":"a"}' } }] }));
    s.chunk(c({}, 'tool_calls'));
    s.end();
    expect(ev.map((e) => e[0])).toEqual([
      'message_start',
      'content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_stop',
      'content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_stop',
      'message_delta', 'message_stop',
    ]);
    expect(ev[1][1].content_block).toEqual({ type: 'text', text: '' });
    expect(ev[5][1]).toMatchObject({ index: 1, content_block: { type: 'tool_use', id: 'c1', name: 'Read' } });
    expect(ev[7][1].delta).toEqual({ type: 'input_json_delta', partial_json: 'th":"a"}' });
    expect(ev[9][1].delta.stop_reason).toBe('tool_use');
  });
});

describe('automatic context size', async () => {
  const { autoNumCtx } = await import('../packages/core/dist/providers/ollama');
  it("leaves short prompts to Ollama's default and rounds long ones up", () => {
    const msg = (n) => ({ model: 'm', messages: [{ role: 'user', content: 'x'.repeat(n) }] });
    expect(autoNumCtx(msg(100), 32768)).toBeUndefined();
    expect(autoNumCtx({ ...msg(70_000), max_tokens: 1000 }, 32768)).toBe(32768);
    expect(autoNumCtx({ ...msg(20_000), max_tokens: 1000 }, 32768)).toBe(8192);
    expect(autoNumCtx({ ...msg(400_000) }, 16384)).toBe(16384);
    // A short prompt that asks for long output (a task writing a whole file) gets room too.
    expect(autoNumCtx({ ...msg(3000), max_tokens: 8192 }, 32768)).toBe(16384);
  });
});
