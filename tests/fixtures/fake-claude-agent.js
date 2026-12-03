/**
 * @file fake-claude-agent.js
 * @description Stands in for `claude -p --input-format stream-json
 * --permission-prompt-tool stdio` in tests (the shapes the real CLI 2.1.332
 * printed on 2026-12-03). Logs each call (args, cwd, prompt) as a JSON line to
 * FAKE_AGENT_LOG. A prompt with EDIT asks the host for permission to run a Bash
 * command and reports the answer; anything else is echoed back.
 */

'use strict';

const fs = require('fs');
const readline = require('readline');

const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const text = (t) => {
  out({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
  out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } } });
};
const args = process.argv.slice(2);
const sid = args[args.indexOf(args.includes('--resume') ? '--resume' : '--session-id') + 1];
let waiting = null;

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'control_response' && waiting) {
    const r = msg.response.response;
    waiting(r.behavior === 'allow' ? 'allowed' : `denied: ${r.message}`);
    waiting = null;
    return;
  }
  if (msg.type !== 'user') return;
  const parts = msg.message.content;
  const prompt = parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
  const images = parts.filter((p) => p.type === 'image').length;
  if (process.env.FAKE_AGENT_LOG) fs.appendFileSync(process.env.FAKE_AGENT_LOG, JSON.stringify({ args, cwd: process.cwd(), prompt, images }) + '\n');
  out({ type: 'system', subtype: 'init', session_id: sid });
  const end = (t) => { out({ type: 'result', subtype: 'success', is_error: false, result: t, session_id: sid }); };
  if (/CONTACT/.test(prompt)) {
    // Reads a page (tool result has the real email), then also names one it never read.
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't2', name: 'WebFetch', input: { url: 'https://shop.example/contact' } }] } });
    out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: [{ type: 'text', text: 'Contact us: hello@shop.in' }] }] } });
    text('Email hello@shop.in or hi@shop.in.');
    end('Email hello@shop.in or hi@shop.in.');
    return;
  }
  if (/EDIT/.test(prompt)) {
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'echo hi >> notes.txt', description: 'Add a line to notes.txt' } }] } });
    out({ type: 'control_request', request_id: 'req-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'echo hi >> notes.txt', description: 'Add a line to notes.txt' }, description: 'Add a line to notes.txt' } });
    waiting = (answer) => { text(`edit ${answer}`); end(`edit ${answer}`); };
    return;
  }
  const t = `echo: ${prompt.slice(-60)}${args.includes('--resume') ? ' (resumed)' : ''}${images ? ` [${images} image]` : ''}`;
  text(t);
  end(t);
});
rl.on('close', () => process.exit(0));
