/**
 * @file tool-text.test.js
 * @description Tool calls a small model writes out as text (Gemma's
 * `glob{pattern:<|"|>*<|"|>}`) come back as real tool calls: the filter on
 * its own, and the Ollama provider end to end against a stub /api/chat.
 */

import { describe, it, expect, afterEach } from 'vitest';
import http from 'http';
import { ToolTextFilter, gemmaArgsToJson } from '../packages/core/dist/providers/tool-text';
import { createOllamaProvider } from '../packages/core/dist/providers/ollama';

const Q = '<|"|>';
const TOOLS = ['glob', 'read', 'bash'];

/** Feeds text to a filter in pieces of `size`; returns shown text and calls. */
function run(text, size = 3, names = TOOLS) {
  const f = new ToolTextFilter(names);
  let shown = '';
  for (let i = 0; i < text.length; i += size) shown += f.push(text.slice(i, i + size));
  shown += f.end();
  return { shown, calls: f.calls.map((c) => ({ name: c.name, args: JSON.parse(c.arguments) })) };
}

describe('gemmaArgsToJson', () => {
  it('reads bare keys, <|"|> strings, numbers, booleans, nesting', () => {
    expect(JSON.parse(gemmaArgsToJson(`{pattern:${Q}*.ts${Q},limit:5,deep:true,opt:{a:[1,${Q}x, "y"${Q}]}}`)))
      .toEqual({ pattern: '*.ts', limit: 5, deep: true, opt: { a: [1, 'x, "y"'] } });
  });
  it('accepts plain JSON and rejects junk', () => {
    expect(JSON.parse(gemmaArgsToJson('{"command": "ls -la"}'))).toEqual({ command: 'ls -la' });
    expect(gemmaArgsToJson('{this is not: args here}')).toBeNull();
    expect(gemmaArgsToJson('{}')).toBe('{}');
  });
});

describe('ToolTextFilter', () => {
  it('turns the leaked call into a real one, at any piece size', () => {
    const text = `[runs glob]\nglob{pattern:${Q}*${Q},path:${Q}hobbies/experiment-lab/scripts${Q}}`;
    for (const size of [1, 2, 5, 1000]) {
      const r = run(text, size);
      expect(r.calls).toEqual([{ name: 'glob', args: { pattern: '*', path: 'hobbies/experiment-lab/scripts' } }]);
      expect(r.shown).toBe('[runs glob]\n');
    }
  });
  it('handles the full <|tool_call>call:name{…}<tool_call|> form', () => {
    const r = run(`<|tool_call>call:read{filePath:${Q}a.txt${Q}}<tool_call|>`, 4);
    expect(r.calls).toEqual([{ name: 'read', args: { filePath: 'a.txt' } }]);
    expect(r.shown).toBe('');
  });
  it('leaves ordinary text, code and unknown names alone', () => {
    const text = 'Use read to open it. bread{x} is fine, unread{a:1} too, and spread{...} and foo{a:1}. Done';
    expect(run(text, 2)).toEqual({ shown: text, calls: [] });
    const js = 'function bash() { return 1 }\nconst o = read; bash {not args at all}';
    expect(run(js, 3)).toEqual({ shown: js, calls: [] });
  });
  it('gives back an unfinished call as text', () => {
    const text = `glob{pattern:${Q}*${Q}`;
    expect(run(text, 2)).toEqual({ shown: text, calls: [] });
  });
  it('only holds back a short tail while streaming', () => {
    const f = new ToolTextFilter(TOOLS);
    expect(f.push('hello there, ')).toBe('hello there, ');
    expect(f.push('let me gl')).toBe('let me ');
    expect(f.push('ance at it')).toBe('glance at it');
  });
});

describe('Ollama provider', () => {
  let srv;
  afterEach(() => srv?.close());

  /** A stub Ollama whose /api/chat streams the given content pieces. */
  async function stub(pieces) {
    srv = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      for (const p of pieces) res.write(JSON.stringify({ message: { role: 'assistant', content: p }, done: false }) + '\n');
      res.end(JSON.stringify({ message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 1, eval_count: 1 }) + '\n');
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    return createOllamaProvider({ url: `http://127.0.0.1:${srv.address().port}` });
  }
  const tools = [{ type: 'function', function: { name: 'glob', parameters: { type: 'object' } } }];

  it('returns a leaked call as a tool call with finish_reason tool_calls', async () => {
    const p = await stub(['Looking.\n', 'glob{pat', `tern:${Q}*${Q}}`]);
    const chunks = [];
    const out = await p.chat({ model: 'm', messages: [{ role: 'user', content: 'list' }], tools }, { onChunk: (c) => chunks.push(c) });
    const m = out.choices[0];
    expect(m.finish_reason).toBe('tool_calls');
    expect(m.message.tool_calls[0].function).toEqual({ name: 'glob', arguments: '{"pattern":"*"}' });
    expect(m.message.content).toBe('Looking.\n');
    expect(chunks.some((c) => c.choices[0]?.delta?.tool_calls)).toBe(true);
  });

  it('passes text through untouched when the request has no tools', async () => {
    const p = await stub(['glob{pattern:', `${Q}*${Q}}`]);
    const out = await p.chat({ model: 'm', messages: [{ role: 'user', content: 'x' }] });
    expect(out.choices[0].message.content).toBe(`glob{pattern:${Q}*${Q}}`);
    expect(out.choices[0].finish_reason).toBe('stop');
  });
});
