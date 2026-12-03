/**
 * @file chat-bridge.test.js
 * @description Chats kept on the hub and the hand-off bridge, end to end: the
 * orchestrator (a stub model that calls hand_off when asked) hands the chat to
 * Claude (the fake CLI); its answer lands labelled as Claude, follow-ups stay
 * with it, @noxio takes the chat back, and chats are saved on disk.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createCore } from '../packages/core/dist/server/app';
import { defaultConfig, mergeConfig } from '../packages/core/dist/kernel/config';

const FAKE_CLAUDE = path.join(__dirname, 'fixtures', 'fake-claude.js');
const TOKEN = 'test-token-chat-0123456789';

/** Orchestrator stand-in: calls hand_off(claude) when the last user message has HAND in it, else says "noxio here". */
function startStub() {
  const srv = http.createServer((req, res) => {
    if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'orch' }] })); return; }
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const b = JSON.parse(body);
      const last = b.messages[b.messages.length - 1];
      offered.push((b.tools ?? []).map((t) => t.function.name));
      const ev = (delta, finish = null) => res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: b.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (last.role === 'user' && /SENDJOB/.test(last.content)) {
        // A small model's habit: send_job (even when not offered) instead of hand_off.
        ev({ tool_calls: [{ index: 0, id: 'c2', type: 'function', function: { name: 'send_job', arguments: JSON.stringify({ node: 'claude', task: 'x' }) } }] }, 'tool_calls');
      } else if (last.role === 'user' && /TOLAPTOP/.test(last.content)) {
        // Seen live: the machine name passed as the model too.
        ev({ tool_calls: [{ index: 0, id: 'c3', type: 'function', function: { name: 'hand_off', arguments: JSON.stringify({ to: 'laptop', model: 'laptop' }) } }] }, 'tool_calls');
      } else if (last.role === 'user' && /HAND/.test(last.content) && b.tools?.some((t) => t.function.name === 'hand_off')) {
        ev({ tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'hand_off', arguments: JSON.stringify({ to: 'claude', reason: 'test work' }) } }] }, 'tool_calls');
      } else {
        ev({ content: 'noxio here' });
        ev({}, 'stop');
      }
      res.end('data: [DONE]\n\n');
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv)));
}

let core, stub, base;
/** The tool names the orchestrator was offered, per model call. */
const offered = [];
const auth = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
const api = async (p, init = {}) => {
  const res = await fetch(base + p, { ...init, headers: { ...auth, ...(init.headers ?? {}) } });
  return { status: res.status, body: await res.json().catch(() => null) };
};
/** Waits until the chat has no running reply and `n` messages. */
const settle = async (id, n, ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) {
    const { body } = await api(`/noxio/chats/${id}`);
    if ((!body.running && body.messages.length >= n) || Date.now() > end) return body;
    await new Promise((r) => setTimeout(r, 50));
  }
};

beforeAll(async () => {
  stub = await startStub();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nx-chat-'));
  const config = mergeConfig(defaultConfig(), {
    nodeId: 'test', server: { host: '127.0.0.1', port: 0 }, token: TOKEN,
    ollama: { url: 'http://127.0.0.1:9' },
    openaiCompat: [{ id: 'stub', url: `http://127.0.0.1:${stub.address().port}` }],
    claude: { enabled: true, command: process.execPath, commandArgs: [FAKE_CLAUDE], timeoutSeconds: 5 },
    orchestrator: { model: 'stub/orch' },
  });
  process.env.FAKE_CLAUDE_MODE = 'ok';
  core = await createCore(config, home, { noActivity: true, log: () => {}, pollMs: 50 });
  base = `http://127.0.0.1:${core.servers[0].address().port}`;
});

afterAll(async () => {
  await core?.close();
  stub?.close();
});

describe('chat bridge', () => {
  let id;

  it('needs the token', async () => {
    expect((await fetch(`${base}/noxio/chats`)).status).toBe(401);
  });

  it('starts with the orchestrator, which answers small things itself', async () => {
    const c = await api('/noxio/chats', { method: 'POST', body: '{}' });
    expect(c.status).toBe(201);
    id = c.body.id;
    expect((await api(`/noxio/chats/${id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'hello' }) })).status).toBe(202);
    const chat = await settle(id, 2);
    expect(chat.title).toBe('hello');
    expect(chat.messages[1]).toMatchObject({ role: 'assistant', by: 'noxio', content: 'noxio here', status: 'done' });
    expect(chat.responder).toBe('noxio');
    // On the chat page, real work goes through hand_off: no ask_claude, and send_job only when asked for.
    expect(offered.at(-1)).toContain('hand_off');
    expect(offered.at(-1)).not.toContain('ask_claude');
    expect(offered.at(-1)).not.toContain('send_job');
  });

  it('hands real work to a bigger model, whose answer is labelled with its name', async () => {
    await api(`/noxio/chats/${id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'HAND write me a poem' }) });
    const chat = await settle(id, 5);
    const [, , , route, reply] = chat.messages;
    expect(route).toMatchObject({ by: 'noxio', handoff: { to: 'claude', reason: 'test work' }, status: 'done' });
    expect(reply).toMatchObject({ role: 'assistant', by: 'claude', status: 'done' });
    expect(reply.content).toMatch(/^echo: /);
    expect(reply.job).toBeTruthy();
    expect(chat.responder).toBe('claude');
  });

  it('keeps follow-ups with that model, and a busy chat refuses a second message', async () => {
    await api(`/noxio/chats/${id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'and another' }) });
    const busy = await api(`/noxio/chats/${id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'too soon' }) });
    expect(busy.status).toBe(409);
    const chat = await settle(id, 7);
    expect(chat.messages[6]).toMatchObject({ by: 'claude', status: 'done' });
  });

  it('@noxio takes the chat back (the mention is not sent on)', async () => {
    await api(`/noxio/chats/${id}/messages`, { method: 'POST', body: JSON.stringify({ content: '@noxio status?' }) });
    const chat = await settle(id, 9);
    expect(chat.messages[7]).toMatchObject({ role: 'user', content: 'status?' });
    expect(chat.messages[8]).toMatchObject({ by: 'noxio', content: 'noxio here' });
    expect(chat.responder).toBe('noxio');
  });

  it('streams a snapshot and live changes over SSE', async () => {
    const ctrl = new AbortController();
    const res = await fetch(`${base}/noxio/chats/${id}/events`, { headers: auth, signal: ctrl.signal });
    expect(res.headers.get('content-type')).toMatch(/text\/event-stream/);
    const reader = res.body.getReader();
    let text = '';
    while (!text.includes('\n\n')) text += new TextDecoder().decode((await reader.read()).value);
    const first = JSON.parse(text.slice(text.indexOf('data:') + 5, text.indexOf('\n\n')));
    expect(first.type).toBe('snapshot');
    expect(first.chat.messages.length).toBe(9);
    await api(`/noxio/chats/${id}`, { method: 'PATCH', body: JSON.stringify({ title: 'renamed' }) });
    while (!text.includes('renamed')) text += new TextDecoder().decode((await reader.read()).value);
    ctrl.abort();
  });

  it('rejects unknown responders, saves chats on disk and deletes them', async () => {
    expect((await api(`/noxio/chats/${id}`, { method: 'PATCH', body: JSON.stringify({ responder: 'nowhere' }) })).status).toBe(400);
    const file = path.join(core.home, 'chats', `${id}.json`);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).title).toBe('renamed');
    expect((await api('/noxio/chats')).body.data[0]).toMatchObject({ id, title: 'renamed', count: 9, running: false });
    expect((await api(`/noxio/chats/${id}`, { method: 'DELETE' })).body.deleted).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
    expect((await api(`/noxio/chats/${id}`)).status).toBe(404);
  });

  it("turns the orchestrator's send_job into a hand-off, unless the user asked for a job", async () => {
    const c = (await api('/noxio/chats', { method: 'POST', body: '{}' })).body;
    await api(`/noxio/chats/${c.id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'SENDJOB write me a poem' }) });
    const chat = await settle(c.id, 3);
    expect(chat.messages[1]).toMatchObject({ by: 'noxio', handoff: { to: 'claude' } });
    expect(chat.messages[2]).toMatchObject({ by: 'claude', status: 'done' });
    expect(chat.responder).toBe('claude');

    const d = (await api('/noxio/chats', { method: 'POST', body: '{}' })).body;
    await api(`/noxio/chats/${d.id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'hi, run a background job later' }) });
    await settle(d.id, 2);
    expect(offered.at(-1)).toContain('send_job');
  });

  it("treats a machine name given as the model as that machine's default model", async () => {
    const c = (await api('/noxio/chats', { method: 'POST', body: '{}' })).body;
    await api(`/noxio/chats/${c.id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'TOLAPTOP list my games folder' }) });
    const chat = await settle(c.id, 2);
    expect(chat.messages[1]).toMatchObject({ by: 'noxio', handoff: { to: 'stub/orch' } });
    expect(chat.responder).toBe('stub/orch');
  });
});
