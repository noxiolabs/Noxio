/**
 * @file claude-provider.test.js
 * @description The Claude provider's limit handling, against a fake CLI:
 * fails fast while limited (no retries, no hang), keeps a reserve for the
 * founder, caps background calls per day, times out a hung call, and never
 * passes ANTHROPIC_API_KEY to the CLI.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs';
import { createClaudeCodeProvider, parseResetTime, toPrompt } from '../packages/core/dist/providers/claude-code';
import { createMemoryStore } from '../packages/core/dist';

const FAKE = path.join(__dirname, 'fixtures', 'fake-claude.js');
const req = { model: 'claude', messages: [{ role: 'user', content: 'hello there' }] };

function make(over = {}) {
  const store = createMemoryStore();
  const p = createClaudeCodeProvider({
    command: process.execPath,
    commandArgs: [FAKE],
    workDir: fs.mkdtempSync(path.join(os.tmpdir(), 'nx-claude-')),
    timeoutSeconds: 5,
    dailyBackgroundLimit: 3,
    backgroundReserve: { fiveHour: 0.6, sevenDay: 0.75 },
    store,
    ...over,
  });
  return { p, store };
}

describe('claude provider', () => {
  beforeEach(() => { process.env.FAKE_CLAUDE_MODE = 'ok'; });

  it('streams text and records the usage windows', async () => {
    const { p } = make();
    const chunks = [];
    const res = await p.chat(req, { onChunk: (c) => chunks.push(c) });
    expect(res.choices[0].message.content).toBe('echo: hello there');
    expect(chunks.some((c) => c.choices[0].delta.content === 'hello there')).toBe(true);
    expect(p.state().windows.five_hour.utilization).toBe(0.07);
    expect(p.status().state).toBe('available');
  });

  it('marks itself limited until the reset and then fails fast without running the CLI', async () => {
    const { p } = make();
    process.env.FAKE_CLAUDE_MODE = 'limit';
    await expect(p.chat(req)).rejects.toMatchObject({ status: 429, code: 'claude_limited' });
    const st = p.status();
    expect(st.state).toBe('limited');
    expect(st.until).toBeGreaterThan(Date.now() + 3600_000);

    process.env.FAKE_CLAUDE_MODE = 'ok';
    const t = Date.now();
    await expect(p.chat(req)).rejects.toMatchObject({ code: 'claude_limited' });
    expect(Date.now() - t).toBeLessThan(100);
  });

  it('stops background calls at the reserve but still serves the founder', async () => {
    const { p } = make();
    process.env.FAKE_CLAUDE_MODE = 'busy-window'; // reports the 5-hour window 80% used
    await p.chat(req, { background: true });
    process.env.FAKE_CLAUDE_MODE = 'ok';
    await expect(p.chat(req, { background: true })).rejects.toMatchObject({ code: 'claude_reserve' });
    await expect(p.chat(req)).resolves.toBeTruthy(); // interactive is not held back
  });

  it('caps background calls per day', async () => {
    const { p } = make({ dailyBackgroundLimit: 2 });
    await p.chat(req, { background: true });
    await p.chat(req, { background: true });
    await expect(p.chat(req, { background: true })).rejects.toMatchObject({ code: 'claude_daily_cap' });
  });

  it('kills a hung call at the timeout', async () => {
    const { p } = make({ timeoutSeconds: 1 });
    process.env.FAKE_CLAUDE_MODE = 'hang';
    await expect(p.chat(req)).rejects.toMatchObject({ status: 504, code: 'timeout' });
  });

  it('reports overload as temporary, not as a limit', async () => {
    const { p } = make();
    process.env.FAKE_CLAUDE_MODE = 'overloaded';
    await expect(p.chat(req)).rejects.toMatchObject({ status: 503, code: 'overloaded' });
    expect(p.status().state).toBe('available');
  });

  it('never hands ANTHROPIC_API_KEY to the CLI', async () => {
    const probe = path.join(os.tmpdir(), `nx-envprobe-${process.pid}.js`);
    fs.writeFileSync(probe, `process.stdin.resume();process.stdin.on('end',()=>{const k=process.env.ANTHROPIC_API_KEY?'LEAKED':'clean';console.log(JSON.stringify({type:'result',is_error:false,result:k}))})`);
    const { p } = make({ commandArgs: [probe] });
    process.env.ANTHROPIC_API_KEY = 'sk-should-not-pass';
    try {
      const res = await p.chat(req);
      expect(res.choices[0].message.content).toBe('clean');
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
  });
});

describe('claude helpers', () => {
  it('parses reset times', () => {
    const now = new Date('2026-11-27T10:00:00').getTime();
    expect(parseResetTime('Claude AI usage limit reached|1795794600', now)).toBe(1795794600_000);
    expect(new Date(parseResetTime("You've hit your limit · resets 3pm", now)).getHours()).toBe(15);
    expect(new Date(parseResetTime('resets at 9:30 am', now)).getDate()).toBe(28); // already past today
  });

  it('flattens a conversation into one prompt', () => {
    const r = toPrompt({ model: 'claude', messages: [{ role: 'system', content: 'be brief' }, { role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }] });
    expect(r.system).toBe('be brief');
    expect(r.prompt).toContain('User: a');
    expect(r.prompt).toContain('Assistant: b');
  });
});
