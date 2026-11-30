/**
 * @file core-server.test.js
 * @description The headless core end to end, with stand-ins for the engines
 * (a stub OpenAI-compatible server and a fake Claude CLI): auth, models,
 * chat, jobs with resumable events, the uncensored rule, and Claude limits
 * (fallback with a label, waiting for the reset, fast 429s).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createCore } from '../packages/core/dist/server/app';
import { defaultConfig, mergeConfig } from '../packages/core/dist/kernel/config';

const FAKE_CLAUDE = path.join(__dirname, 'fixtures', 'fake-claude.js');
const TOKEN = 'test-token-0123456789abcdef';

/** A tiny OpenAI-compatible engine: streams back "stub says: <last user message>". */
function startStub() {
  const srv = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'small' }, { id: 'big-abliterated' }] }));
      return;
    }
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const b = JSON.parse(body);
      const last = b.messages[b.messages.length - 1].content;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const piece of ['stub says: ', String(last)]) {
        res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: b.model, choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: b.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv)));
}

let core;
let stub;
let base;
const auth = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
const api = async (p, init = {}) => {
  const res = await fetch(base + p, { ...init, headers: { ...auth, ...(init.headers ?? {}) } });
  return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
};
const waitJob = async (id, until = (j) => ['done', 'failed', 'cancelled'].includes(j.status), ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) {
    const { body } = await api(`/noxio/jobs/${id}`);
    if (until(body) || Date.now() > end) return body;
    await new Promise((r) => setTimeout(r, 50));
  }
};

beforeAll(async () => {
  stub = await startStub();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nx-core-'));
  const config = mergeConfig(defaultConfig(), {
    nodeId: 'test',
    server: { host: '127.0.0.1', port: 0 },
    token: TOKEN,
    ollama: { url: 'http://127.0.0.1:9' }, // nothing there: Ollama "down"
    openaiCompat: [{ id: 'stub', url: `http://127.0.0.1:${stub.address().port}` }],
    claude: { enabled: true, command: process.execPath, commandArgs: [FAKE_CLAUDE], timeoutSeconds: 5 },
    allowUncensored: false,
  });
  process.env.FAKE_CLAUDE_MODE = 'ok';
  core = await createCore(config, home, { noActivity: true, log: () => {}, pollMs: 100 });
  base = `http://127.0.0.1:${core.servers[0].address().port}`;
});

afterAll(async () => {
  await core?.close();
  stub?.close();
});

describe('noxio serve', () => {
  it('answers /health without a token and everything else only with it', async () => {
    expect((await fetch(`${base}/health`)).status).toBe(200);
    expect((await fetch(`${base}/v1/models`)).status).toBe(401);
    expect((await fetch(`${base}/v1/models`, { headers: { authorization: 'Bearer wrong-token-wrong-token' } })).status).toBe(401);
  });

  it('serves the status page without a token (its data calls still need one)', async () => {
    const res = await fetch(`${base}/ui`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/text\/html/);
    expect(res.headers.get('content-security-policy')).toMatch(/default-src 'self'/);
    expect(await res.text()).toContain('/noxio/status');
    expect((await fetch(`${base}/noxio/jobs`)).status).toBe(401);
  });

  it('serves the chat page without a token', async () => {
    const res = await fetch(`${base}/chat`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-security-policy')).toMatch(/default-src 'self'/);
    const html = await res.text();
    expect(html).toContain('/v1/chat/completions');
    // The inline script must parse (it is a template literal with escapes in it).
    const js = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));
    expect(() => new Function(js)).not.toThrow();
    expect(html).toContain('/v1/uploads');
  });

  it('saves uploads under <home>/uploads with a safe name, only with the token', async () => {
    const data = Buffer.from('d8:announce3:urle');
    expect((await fetch(`${base}/v1/uploads?name=a.torrent`, { method: 'POST', body: data })).status).toBe(401);
    const r = await fetch(`${base}/v1/uploads?name=${encodeURIComponent('../../evil name?.torrent')}`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: data });
    const b = await r.json();
    expect(r.status).toBe(200);
    expect(path.dirname(b.path)).toBe(path.join(core.home, 'uploads'));
    expect(path.basename(b.path)).toMatch(/^[a-z0-9]+-evil name_\.torrent$/);
    expect(fs.readFileSync(b.path).equals(data)).toBe(true);
    const big = await fetch(`${base}/v1/uploads?name=big.bin`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: Buffer.alloc(11 * 1024 * 1024) }).catch(() => ({ status: 413 }));
    expect(big.status).toBe(413);
    expect((await api('/v1/uploads', { method: 'POST' })).status).toBe(400);
  });

  it('speaks the Anthropic Messages format (whole and streamed), with x-api-key auth', async () => {
    const h = { 'x-api-key': TOKEN, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' };
    const body = { model: 'stub/small', max_tokens: 50, system: 'sys', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi there' }] }] };
    const whole = await (await fetch(`${base}/v1/messages`, { method: 'POST', headers: h, body: JSON.stringify(body) })).json();
    expect(whole).toMatchObject({ type: 'message', role: 'assistant', model: 'stub/small', stop_reason: 'end_turn' });
    expect(whole.content[0].text).toBe('stub says: hi there');

    const res = await fetch(`${base}/v1/messages`, { method: 'POST', headers: h, body: JSON.stringify({ ...body, stream: true }) });
    const text = await res.text();
    const events = [...text.matchAll(/^event: (\w+)$/gm)].map((m) => m[1]);
    expect(events[0]).toBe('message_start');
    expect(events.at(-1)).toBe('message_stop');
    const deltas = [...text.matchAll(/"text_delta","text":"([^"]*)"/g)].map((m) => m[1]).join('');
    expect(deltas).toBe('stub says: hi there');

    const bad = await fetch(`${base}/v1/messages`, { method: 'POST', headers: h, body: JSON.stringify({ model: 'stub/small' }) });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error.type).toBe('invalid_request_error');
    const count = await (await fetch(`${base}/v1/messages/count_tokens`, { method: 'POST', headers: h, body: JSON.stringify(body) })).json();
    expect(count.input_tokens).toBeGreaterThan(0);
  });

  it('model pull: refuses uncensored models here, reports a missing Ollama', async () => {
    const r1 = await api('/noxio/models/pull', { method: 'POST', body: JSON.stringify({ model: 'some-model-abliterated' }) });
    expect(r1.status).toBe(403);
    const r2 = await api('/noxio/models/pull', { method: 'POST', body: JSON.stringify({ model: 'small-model' }) });
    expect(r2.status).toBe(503);
    const r3 = await api('/noxio/models/pull', { method: 'POST', body: JSON.stringify({ model: 'x@nowhere' }) });
    expect(r3.status).toBe(404);
  });

  it('lists models from every provider, flagging uncensored ones', async () => {
    const { body } = await api('/v1/models');
    const ids = body.data.map((m) => m.id);
    expect(ids).toEqual(expect.arrayContaining(['noxio', 'stub/small', 'stub/big-abliterated', 'claude', 'claude/haiku']));
    expect(body.data.find((m) => m.id === 'stub/big-abliterated').uncensored).toBe(true);
  });

  it('chats (non-streaming and streaming)', async () => {
    const msg = { model: 'stub/small', messages: [{ role: 'user', content: 'ping' }] };
    const { body } = await api('/v1/chat/completions', { method: 'POST', body: JSON.stringify(msg) });
    expect(body.choices[0].message.content).toBe('stub says: ping');

    const res = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: auth, body: JSON.stringify({ ...msg, stream: true }) });
    const text = await res.text();
    expect(text).toContain('data: [DONE]');
    expect(text).toContain('"content":"ping"');
  });

  it('refuses uncensored models where they are not allowed', async () => {
    const r = await api('/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'stub/big-abliterated', messages: [{ role: 'user', content: 'x' }] }) });
    expect(r.status).toBe(403);
    const j = await api('/noxio/jobs', { method: 'POST', body: JSON.stringify({ model: 'stub/big-abliterated', prompt: 'x' }) });
    expect(j.status).toBe(403);
  });

  it('gives a clear error for an unknown model or node', async () => {
    expect((await api('/noxio/jobs', { method: 'POST', body: JSON.stringify({ model: 'nope', prompt: 'x' }) })).status).toBe(404);
    expect((await api('/noxio/jobs', { method: 'POST', body: JSON.stringify({ model: 'small@nowhere', prompt: 'x' }) })).status).toBe(404);
  });

  it('runs a job and serves its events, resumable from any seq', async () => {
    const { body: job } = await api('/noxio/jobs', { method: 'POST', body: JSON.stringify({ model: 'stub/small', prompt: 'hello', title: 't' }) });
    const done = await waitJob(job.id);
    expect(done.status).toBe('done');
    expect(done.text).toBe('stub says: hello');

    const all = (await (await fetch(`${base}/noxio/jobs/${job.id}/events`, { headers: auth })).text()).trim().split('\n').map(JSON.parse);
    expect(all.map((e) => e.seq)).toEqual(all.map((_, i) => i + 1));
    expect(all.some((e) => e.type === 'done')).toBe(true);
    const tail = (await (await fetch(`${base}/noxio/jobs/${job.id}/events?after=${all.length - 2}`, { headers: auth })).text()).trim().split('\n');
    expect(tail).toHaveLength(2);
  });

  describe('when Claude is limited', () => {
    it('labels the answer when a fallback model ran instead', async () => {
      process.env.FAKE_CLAUDE_MODE = 'limit';
      const { body: job } = await api('/noxio/jobs', { method: 'POST', body: JSON.stringify({ model: 'claude', prompt: 'plan it', fallbackModel: 'stub/small' }) });
      const done = await waitJob(job.id);
      expect(done.status).toBe('done');
      expect(done.text).toBe('stub says: plan it');
      expect(done.note).toMatch(/answered by stub\/small instead: Claude is limited until/);
    });

    it('waits for the reset when there is no fallback (no retry loop, no crash)', async () => {
      const { body: job } = await api('/noxio/jobs', { method: 'POST', body: JSON.stringify({ model: 'claude', prompt: 'review it' }) });
      const w = await waitJob(job.id, (j) => j.status === 'waiting');
      expect(w.status).toBe('waiting');
      expect(w.reason).toMatch(/limited until .*will run after/);
      expect(w.notBefore).toBeGreaterThan(Date.now() + 3600_000);
      expect(w.attempts).toBe(1);
    });

    it('answers a direct chat with a fast 429 and Retry-After', async () => {
      const t = Date.now();
      const r = await api('/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'claude', messages: [{ role: 'user', content: 'x' }] }) });
      expect(r.status).toBe(429);
      expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(3600);
      expect(Date.now() - t).toBeLessThan(500);
    });
  });
});
