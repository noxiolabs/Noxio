/**
 * @file chat-node-tools.test.js
 * @description PC models with tools in the chat, end to end: a hub, a node with
 * tools enabled (work folder = a temp dir) and a stub model that calls tools.
 * Reading runs straight away on the node; writing waits for Approve in the chat
 * and runs on the node; a denied write doesn't happen; a node without
 * tools.enabled refuses tool calls.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createCore } from '../packages/core/dist/server/app';
import { defaultConfig, mergeConfig } from '../packages/core/dist/kernel/config';

const TOKEN = 'test-token-tools-0123456789';
const NODE_TOKEN = 'node-token-tools-0123456789';

/** 'big' asks for list_dir on LIST, write_file on WRITE (file name after it), and reports tool results. */
function startStub() {
  const srv = http.createServer((req, res) => {
    if (req.url.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'big' }] })); return; }
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const b = JSON.parse(body);
      const last = b.messages[b.messages.length - 1];
      let out;
      const anyUser = (re) => b.messages.some((m) => m.role === 'user' && typeof m.content === 'string' && re.test(m.content));
      if (anyUser(/STUBBORN/) && last.role === 'user') out = { content: 'Call them on +91 98765 43210.' };
      else if (last.role === 'user' && /Noxio check/.test(last.content)) out = { content: "I haven't checked their email; I can read their Contact page." };
      else if (last.role === 'user' && /EMAIL/.test(last.content)) out = { content: 'Write to hi@example.in.' };
      else if (last.role === 'tool') out = { content: `result: ${last.content}` };
      else if (/LIST/.test(last.content) && b.tools?.some((t) => t.function.name === 'list_dir')) out = { tool_calls: [{ index: 0, id: 'c-list', type: 'function', function: { name: 'list_dir', arguments: '{}' } }] };
      else if (/STUCK/.test(last.content)) out = { tool_calls: [{ index: 0, id: 'c-ask', type: 'function', function: { name: 'ask_claude', arguments: JSON.stringify({ question: 'how do I list hidden files?' }) } }] };
      else if (/RUN (.+)/.test(last.content)) out = { tool_calls: [{ index: 0, id: `c-${Date.now()}`, type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: last.content.match(/RUN (.+)/)[1] }) } }] };
      else if (/WRITE (\S+)/.test(last.content)) out = { tool_calls: [{ index: 0, id: `c-${Date.now()}`, type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: last.content.match(/WRITE (\S+)/)[1], content: 'written by the model' }) } }] };
      else out = { content: `tools offered: ${(b.tools ?? []).map((t) => t.function.name).join(',')}` };
      const finish = out.tool_calls ? 'tool_calls' : 'stop';
      if (!b.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'x', object: 'chat.completion', created: 0, model: b.model, choices: [{ index: 0, message: { role: 'assistant', content: out.content ?? '', ...(out.tool_calls ? { tool_calls: out.tool_calls.map(({ index, ...c }) => c) } : {}) }, finish_reason: finish }] }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const ev = (delta, f = null) => res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: b.model, choices: [{ index: 0, delta, finish_reason: f }] })}\n\n`);
      ev(out);
      ev({}, finish);
      res.end('data: [DONE]\n\n');
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv)));
}

let hub, node, plain, stub, base, work;
const auth = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
const api = async (p, init = {}) => {
  const res = await fetch(base + p, { ...init, headers: { ...auth, ...(init.headers ?? {}) } });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const until = async (fn, ms = 10000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 40));
  }
};
const chatOf = async (id) => (await api(`/noxio/chats/${id}`)).body;
const settle = (id, n) => until(async () => { const c = await chatOf(id); return !c.running && c.messages.length >= n ? c : null; });
const say = (id, content) => api(`/noxio/chats/${id}/messages`, { method: 'POST', body: JSON.stringify({ content }) });

beforeAll(async () => {
  process.env.FAKE_CLAUDE_MODE = 'judge';
  stub = await startStub();
  const stubUrl = `http://127.0.0.1:${stub.address().port}`;
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'nx-tools-work-'));
  fs.writeFileSync(path.join(work, 'hello.txt'), 'hi');
  const nodeCfg = (extra) => mergeConfig(defaultConfig(), {
    nodeId: 'lab', server: { host: '127.0.0.1', port: 0 }, token: NODE_TOKEN, ollama: { url: 'http://127.0.0.1:9' },
    openaiCompat: [{ id: 'stub', url: stubUrl }], claude: { enabled: false }, allowUncensored: true, ...extra,
  });
  node = await createCore(nodeCfg({ tools: { enabled: true, workDir: work } }), fs.mkdtempSync(path.join(os.tmpdir(), 'nx-tools-node-')), { noActivity: true, log: () => {}, pollMs: 50 });
  plain = await createCore(nodeCfg({}), fs.mkdtempSync(path.join(os.tmpdir(), 'nx-tools-plain-')), { noActivity: true, log: () => {}, pollMs: 50 });
  hub = await createCore(mergeConfig(defaultConfig(), {
    nodeId: 'hub', server: { host: '127.0.0.1', port: 0 }, token: TOKEN, ollama: { url: 'http://127.0.0.1:9' },
    openaiCompat: [{ id: 'stub', url: stubUrl }], orchestrator: { model: 'stub/big' },
    // Claude here is only Auto mode's judge (the fake CLI in judge mode).
    claude: { enabled: true, command: process.execPath, commandArgs: [path.join(__dirname, 'fixtures', 'fake-claude.js')], timeoutSeconds: 5 },
    nodes: [{ id: 'lab', url: `http://127.0.0.1:${node.servers[0].address().port}`, token: NODE_TOKEN, allowUncensored: true, defaultModel: 'stub/big', tools: true }],
  }), fs.mkdtempSync(path.join(os.tmpdir(), 'nx-tools-hub-')), { noActivity: true, log: () => {}, pollMs: 50 });
  base = `http://127.0.0.1:${hub.servers[0].address().port}`;
});

afterAll(async () => {
  await hub?.close();
  await node?.close();
  await plain?.close();
  stub?.close();
});

describe('PC models with tools in the chat', () => {
  let id;

  it('offers the node tools plus web tools, and runs reads on the node without asking', async () => {
    id = (await api('/noxio/chats', { method: 'POST', body: JSON.stringify({ responder: 'lab' }) })).body.id;
    await say(id, 'which tools?');
    let chat = await settle(id, 2);
    expect(chat.messages[1].content).toBe('tools offered: run_command,read_file,list_dir,write_file,edit_file,browser,web_search,read_page,ask_claude');
    await say(id, 'LIST the folder');
    chat = await settle(id, 4);
    expect(chat.messages[3].steps).toEqual(['list .']);
    expect(chat.messages[3].content).toContain('hello.txt (2 bytes)');
    expect(chat.messages[3]).toMatchObject({ status: 'done', by: 'stub/big@lab' });
  });

  it('waits for Approve before writing, then writes on the node', async () => {
    await say(id, 'WRITE out.txt');
    const perm = await until(async () => (await chatOf(id)).messages[5]?.permission);
    expect(perm.title).toBe('Write out.txt on lab');
    expect(fs.existsSync(path.join(work, 'out.txt'))).toBe(false);
    await api(`/noxio/chats/${id}/permission`, { method: 'POST', body: JSON.stringify({ id: perm.id, allow: true }) });
    const chat = await settle(id, 6);
    expect(fs.readFileSync(path.join(work, 'out.txt'), 'utf8')).toBe('written by the model');
    expect(chat.messages[5].steps).toEqual(['write out.txt', '✓ approved: Write out.txt on lab']);
    expect(chat.messages[5].content).toContain('"ok":true');
  });

  it('does not write when the user denies it', async () => {
    await say(id, 'WRITE nope.txt');
    const perm = await until(async () => (await chatOf(id)).messages[7]?.permission);
    await api(`/noxio/chats/${id}/permission`, { method: 'POST', body: JSON.stringify({ id: perm.id, allow: false }) });
    const chat = await settle(id, 8);
    expect(fs.existsSync(path.join(work, 'nope.txt'))).toBe(false);
    expect(chat.messages[7].content).toContain('The user denied this');
  });

  it('a node without tools.enabled refuses tool calls', async () => {
    const res = await fetch(`http://127.0.0.1:${plain.servers[0].address().port}/noxio/tools/run`, {
      method: 'POST', headers: { authorization: `Bearer ${NODE_TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify({ tool: 'list_dir', args: {} }),
    });
    expect(res.status).toBe(404);
  });
});

describe('fact check for models without tools', () => {
  it('gets one rewrite without the unbacked detail', async () => {
    const c = (await api('/noxio/chats', { method: 'POST', body: JSON.stringify({ responder: 'laptop' }) })).body.id;
    await say(c, 'EMAIL of the shop?');
    const m = (await settle(c, 2)).messages[1];
    expect(m.content).toBe("I haven't checked their email; I can read their Contact page.");
    expect(m.steps).toEqual(['⚠ rewriting without details nothing backs up: hi@example.in']);
    expect(m.unverified).toBeUndefined();
  });

  it('flags what is still unbacked after the rewrite', async () => {
    const c = (await api('/noxio/chats', { method: 'POST', body: JSON.stringify({ responder: 'laptop' }) })).body.id;
    await say(c, 'STUBBORN phone?');
    const m = (await settle(c, 2)).messages[1];
    expect(m.unverified).toEqual(['+91 98765 43210']);
    expect(m.content).toMatch(/⚠ Not found in anything read for this reply, may be wrong: `\+91 98765 43210`$/);
    expect(m.status).toBe('done');
  });
});

describe('ask_claude', () => {
  it('gets directions from Claude and passes them back to the model, logged in the steps', async () => {
    process.env.FAKE_JUDGE_REPLY = 'Use ls -la in the folder.';
    const id = (await api('/noxio/chats', { method: 'POST', body: JSON.stringify({ responder: 'lab' }) })).body.id;
    await say(id, 'I am STUCK');
    const m = (await settle(id, 2)).messages[1];
    expect(m.steps).toEqual(['asked Claude: how do I list hidden files?', '💬 Claude: Use ls -la in the folder.']);
    expect(m.content).toBe('result: {"advice":"Use ls -la in the folder."}');
  });
});

describe('Auto mode', () => {
  let id;
  const steps = async (n) => (await settle(id, n)).messages[n - 1];

  it('asks the model once to check details it never read, and shows only the new reply', async () => {
    const c = (await api('/noxio/chats', { method: 'POST', body: JSON.stringify({ responder: 'lab' }) })).body.id;
    await say(c, 'EMAIL of the shop?');
    const chat = await settle(c, 2);
    expect(chat.messages[1].content).toBe("I haven't checked their email; I can read their Contact page.");
    expect(chat.messages[1].steps).toEqual(["⚠ checking details it hadn't read: hi@example.in"]);
    expect(chat.messages[1].unverified).toBeUndefined();
  });

  it('flags details that are still unsourced after the check', async () => {
    const c = (await api('/noxio/chats', { method: 'POST', body: JSON.stringify({ responder: 'lab' }) })).body.id;
    await say(c, 'STUBBORN phone?');
    const chat = await settle(c, 2);
    expect(chat.messages[1].content).toBe('Call them on +91 98765 43210.\n\n---\n⚠ Not found in anything read for this reply, may be wrong: `+91 98765 43210`');
    expect(chat.messages[1].unverified).toEqual(['+91 98765 43210']);
    expect(chat.messages[1].status).toBe('done');
  });

  it('runs read-only commands without asking, and logs it', async () => {
    id = (await api('/noxio/chats', { method: 'POST', body: JSON.stringify({ responder: 'lab', auto: true }) })).body.id;
    expect((await chatOf(id)).auto).toBe(true);
    await say(id, 'RUN ls');
    const m = await steps(2);
    expect(m.steps).toEqual(['$ ls', '✓ auto-approved (read-only): Run a command on lab']);
    expect(m.content).toContain('hello.txt');
  });

  it('lets the Claude judge approve a safe write', async () => {
    process.env.FAKE_JUDGE_REPLY = '{"verdict":"safe","reason":"a small note in the work folder"}';
    await say(id, 'WRITE auto.txt');
    const m = await steps(4);
    expect(m.steps).toEqual(['write auto.txt', '✓ auto-approved (Claude: a small note in the work folder): Write auto.txt on lab']);
    expect(fs.existsSync(path.join(work, 'auto.txt'))).toBe(true);
  });

  it('asks the user, with the reason, when the judge says ask', async () => {
    process.env.FAKE_JUDGE_REPLY = '{"verdict":"ask","reason":"overwrites a file"}';
    await say(id, 'WRITE asked.txt');
    const perm = await until(async () => (await chatOf(id)).messages[5]?.permission);
    expect(perm.reason).toBe('Auto mode asks you: overwrites a file');
    await api(`/noxio/chats/${id}/permission`, { method: 'POST', body: JSON.stringify({ id: perm.id, allow: false }) });
    await steps(6);
    expect(fs.existsSync(path.join(work, 'asked.txt'))).toBe(false);
  });

  it('always asks for denylisted commands, even when the judge would say safe', async () => {
    process.env.FAKE_JUDGE_REPLY = '{"verdict":"safe","reason":"fine"}';
    await say(id, 'RUN rm hello.txt');
    const perm = await until(async () => (await chatOf(id)).messages[7]?.permission);
    expect(perm.reason).toBe('Auto mode asks you: deletes files');
    await api(`/noxio/chats/${id}/permission`, { method: 'POST', body: JSON.stringify({ id: perm.id, allow: false }) });
    await steps(8);
    expect(fs.existsSync(path.join(work, 'hello.txt'))).toBe(true);
  });

  it('asks when the judge fails', async () => {
    process.env.FAKE_JUDGE_REPLY = 'FAIL';
    await say(id, 'WRITE failjudge.txt');
    const perm = await until(async () => (await chatOf(id)).messages[9]?.permission);
    expect(perm.reason).toMatch(/^Auto mode asks you: reviewer unavailable/);
    await api(`/noxio/chats/${id}/permission`, { method: 'POST', body: JSON.stringify({ id: perm.id, allow: false }) });
    await steps(10);
  });

  it('can be switched off per chat', async () => {
    await api(`/noxio/chats/${id}`, { method: 'PATCH', body: JSON.stringify({ auto: false }) });
    await say(id, 'RUN ls');
    const perm = await until(async () => (await chatOf(id)).messages[11]?.permission);
    expect(perm.reason).toBeUndefined();
    await api(`/noxio/chats/${id}/permission`, { method: 'POST', body: JSON.stringify({ id: perm.id, allow: false }) });
    await steps(12);
  });
});
