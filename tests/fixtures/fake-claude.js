/**
 * @file fake-claude.js
 * @description Stands in for `claude -p --output-format stream-json` in tests.
 * Prints the same event shapes the real CLI printed on 2026-11-27 (CLI 2.1.332).
 * FAKE_CLAUDE_MODE: ok | limit | busy-window | overloaded | hang | judge (prints FAKE_JUDGE_REPLY)
 */

'use strict';

const mode = process.env.FAKE_CLAUDE_MODE || 'ok';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const now = Math.floor(Date.now() / 1000);
let prompt = '';
process.stdin.on('data', (d) => { prompt += d; });
process.stdin.on('end', () => {
  // Tests count calls through this file (one line per call).
  if (process.env.FAKE_CLAUDE_LOG) require('fs').appendFileSync(process.env.FAKE_CLAUDE_LOG, `${mode}\n`);
  out({ type: 'system', subtype: 'init', model: 'claude-fake-1', apiKeySource: 'none' });
  if (mode === 'hang') { setInterval(() => {}, 1000); return; }
  if (mode === 'limit') {
    out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: now + 7200, rateLimitType: 'five_hour', unifiedWindows: { five_hour: { utilization: 1, resetsAt: now + 7200, status: 'rejected' } } } });
    out({ type: 'result', subtype: 'success', is_error: true, result: `Claude AI usage limit reached|${now + 7200}` });
    process.exit(1);
  }
  if (mode === 'overloaded') {
    out({ type: 'result', subtype: 'error', is_error: true, result: 'API Error: 529 overloaded' });
    process.exit(1);
  }
  if (mode === 'judge') {
    // Auto mode's reviewer: reply with FAKE_JUDGE_REPLY (or fail when it is 'FAIL').
    const reply = process.env.FAKE_JUDGE_REPLY || '{"verdict":"ask","reason":"no reply set"}';
    if (reply === 'FAIL') { out({ type: 'result', subtype: 'error', is_error: true, result: 'API Error: 500' }); process.exit(1); }
    out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: reply } } });
    out({ type: 'result', subtype: 'success', is_error: false, result: reply, usage: { input_tokens: 3, output_tokens: 5 } });
    return;
  }
  const util = mode === 'busy-window' ? 0.8 : 0.07;
  out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'echo: ' } } });
  out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: prompt.trim().slice(0, 40) } } });
  out({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: now + 3600, rateLimitType: 'five_hour', unifiedWindows: { five_hour: { utilization: util, resetsAt: now + 3600, status: 'allowed' }, seven_day: { utilization: 0.1, resetsAt: now + 86400, status: 'allowed' } } } });
  out({ type: 'result', subtype: 'success', is_error: false, result: `echo: ${prompt.trim().slice(0, 40)}`, usage: { input_tokens: 3, output_tokens: 5 } });
});
