/**
 * @file auto-route.test.js
 * @description The virtual model 'auto' (OpenCode's bridge to the PC), end to
 * end with a hub, a node standing in for the PC, and a stub model server that
 * records every request. Checks the router only runs on a new laptop-session
 * message (never on tool rounds or once a session is on the PC), sessions
 * stick, mentions move them, tool calls pass through, and a PC that needs the
 * user's OK parks the job until "approve".
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createCore } from '../packages/core/dist/server/app';
import { defaultConfig, mergeConfig } from '../packages/core/dist/kernel/config';

const TOKEN = 'test-token-auto-0123456789';
const NODE_TOKEN = 'node-token-auto-0123456789';

/**
 * One stub server for every model. 'orch' is the laptop model: as the router
 * (its system prompt starts "You route") it answers PC when the message has
 * BIG in it; otherwise it says "laptop here". 'big' (on the node) answers
 * "big here", or calls a tool when asked to TOOL and the request has tools.
 */
function startStub(calls) {
  const srv = http.createServer((req, res) => {
    if (req.url.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'orch' }, { id: 'big' }] })); return; }
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const b = JSON.parse(body);
      const router = String(b.messages[0]?.content ?? '').startsWith('You route');
      const last = b.messages[b.messages.length - 1];
      calls.push({ model: b.model, router, last: last.role, text: String(last.content ?? '') });
      let out;
      if (router) out = { content: /BIG/.test(last.content) ? 'PC' : 'LAPTOP' };
      else if (b.model === 'big' && last.role === 'user' && /TOOL/.test(last.content) && b.tools?.length) out = { tool_calls: [{ index: 0, id: 't1', type: 'function', function: { name: 'read', arguments: '{"path":"a.txt"}' } }] };
      else out = { content: b.model === 'big' ? 'big here' : 'laptop here' };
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

let hub, node, stub, base;
const calls = [];
const sim = { id: 'sim', systems: ['main', 'lab'], state: 'lab', async status() { return this.state; }, async powerOn(s) { this.state = s; }, async switchTo(s) { this.state = s; } };
let mainInUse = false;

/** Sends one streaming request as OpenCode would; returns the answer text, reasoning lines and tool calls. */
async function ask(session, messages, extra = {}) {
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', ...(session ? { 'x-session-id': session } : {}) },
    body: JSON.stringify({ model: 'auto', stream: true, messages, ...extra }),
  });
  expect(res.status).toBe(200);
  const text = await res.text();
  let content = ''; let reasoning = ''; const tools = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
    const c = JSON.parse(line.slice(6));
    const d = c.choices?.[0]?.delta ?? {};
    if (d.content) content += d.content;
    if (d.reasoning) reasoning += d.reasoning;
    if (d.tool_calls) tools.push(...d.tool_calls);
  }
  return { content, reasoning, tools };
}
const user = (t) => ({ role: 'user', content: t });
const routerCalls = () => calls.filter((c) => c.router).length;

beforeAll(async () => {
  stub = await startStub(calls);
  const stubUrl = `http://127.0.0.1:${stub.address().port}`;
  node = await createCore(mergeConfig(defaultConfig(), {
    nodeId: 'lab', server: { host: '127.0.0.1', port: 0 }, token: NODE_TOKEN, ollama: { url: 'http://127.0.0.1:9' },
    openaiCompat: [{ id: 'stub', url: stubUrl }], claude: { enabled: false }, allowUncensored: true,
  }), fs.mkdtempSync(path.join(os.tmpdir(), 'nx-auto-node-')), { noActivity: true, log: () => {}, pollMs: 50 });
  hub = await createCore(mergeConfig(defaultConfig(), {
    nodeId: 'hub', server: { host: '127.0.0.1', port: 0 }, token: TOKEN, ollama: { url: 'http://127.0.0.1:9' },
    openaiCompat: [{ id: 'stub', url: stubUrl }], claude: { enabled: false },
    orchestrator: { model: 'stub/orch' },
    nodes: [
      { id: 'main', url: 'http://127.0.0.1:9', token: NODE_TOKEN, slot: 'pc', allowUncensored: false },
      { id: 'lab', url: `http://127.0.0.1:${node.servers[0].address().port}`, token: NODE_TOKEN, slot: 'pc', allowUncensored: true, defaultModel: 'stub/big' },
    ],
    slots: [{ id: 'pc', power: 'sim', userIdleSeconds: 600 }],
  }), fs.mkdtempSync(path.join(os.tmpdir(), 'nx-auto-hub-')), { noActivity: true, log: () => {}, pollMs: 50 });
  hub.manager.addPowerController(sim);
  const mainNode = hub.manager.nodes.get('main');
  mainNode.status = async () => {
    if (sim.state !== 'main') throw new Error('down');
    return { nodeId: 'main', version: 't', jobs: { running: 0, queued: 0 }, allowUncensored: false, keepAwake: false,
      activity: { gpu: null, userIdleSeconds: mainInUse ? 5 : 99999 } };
  };
  base = `http://127.0.0.1:${hub.servers[0].address().port}`;
});

afterAll(async () => {
  await hub?.close();
  await node?.close();
  stub?.close();
});

describe("virtual model 'auto'", () => {
  it('is listed in /v1/models', async () => {
    const res = await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect((await res.json()).data.map((m) => m.id)).toContain('auto');
  });

  it('keeps quick messages on the laptop and labels who answered', async () => {
    const r = await ask('s1', [{ role: 'system', content: 'You are opencode' }, user('hi there')]);
    expect(r.content).toBe('laptop here');
    expect(r.reasoning).toContain('→ stub/orch');
    expect(routerCalls()).toBe(1);
  });

  it('hands real work to the PC, then stays there without asking the router again', async () => {
    const before = routerCalls();
    const h = [{ role: 'system', content: 'You are opencode' }, user('BIG refactor please')];
    const r1 = await ask('s2', h);
    expect(r1.content).toBe('big here');
    expect(r1.reasoning).toContain('→ stub/big@lab');
    expect(routerCalls()).toBe(before + 1);

    // A follow-up, even a small one, stays on the PC and skips the router.
    const r2 = await ask('s2', [...h, { role: 'assistant', content: 'big here' }, user('thanks, hi')]);
    expect(r2.content).toBe('big here');
    expect(routerCalls()).toBe(before + 1);
  });

  it('passes tool calls through, and tool rounds go straight to the same model', async () => {
    const before = routerCalls();
    const tools = [{ type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }];
    const h = [{ role: 'system', content: 'You are opencode' }, user('@pc TOOL read a.txt')];
    const r1 = await ask('s3', h, { tools });
    expect(r1.tools[0]?.function?.name).toBe('read');
    expect(calls.at(-1)).toMatchObject({ model: 'big', text: 'TOOL read a.txt' }); // the mention is removed
    const r2 = await ask('s3', [...h,
      { role: 'assistant', content: '', tool_calls: [{ id: 't1', type: 'function', function: { name: 'read', arguments: '{"path":"a.txt"}' } }] },
      { role: 'tool', tool_call_id: 't1', content: 'file text' }], { tools });
    expect(r2.content).toBe('big here');
    expect(r2.reasoning).not.toContain('→'); // no label on tool rounds
    expect(routerCalls()).toBe(before); // a mention and a tool round: router never asked
  });

  it('@noxio takes a session back to the laptop', async () => {
    const r = await ask('s2', [user('BIG refactor please'), { role: 'assistant', content: 'big here' }, user('@noxio quick one')]);
    expect(r.content).toBe('laptop here');
    expect(calls.at(-1)).toMatchObject({ model: 'orch', text: 'quick one' });
  });

  it('without a session header, the first message keys the session', async () => {
    const h = [user('BIG unique task 42')];
    expect((await ask(null, h)).content).toBe('big here');
    const before = routerCalls();
    expect((await ask(null, [...h, { role: 'assistant', content: 'big here' }, user('hi')])).content).toBe('big here');
    expect(routerCalls()).toBe(before);
  });

  it('parks the job when the PC is in use on main, and "approve" runs it', async () => {
    sim.state = 'main';
    mainInUse = true;
    Object.assign(hub.manager.slots.get('pc'), { power: 'main', powerCheckedAt: 0, batch: null });
    const h = [user('BIG job while I game')];
    const r1 = await ask('s5', h);
    expect(r1.content).toMatch(/⏸/);
    expect(r1.content).toMatch(/approve/);
    expect(sim.state).toBe('main'); // nothing switched without the OK
    const r2 = await ask('s5', [...h, { role: 'assistant', content: r1.content }, user('approve')]);
    expect(r2.content).toBe('big here');
    expect(sim.state).toBe('lab');
    mainInUse = false;
  }, 15000);
});
