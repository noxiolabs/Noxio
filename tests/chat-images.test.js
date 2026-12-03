/**
 * @file chat-images.test.js
 * @description Images on the chat page: uploads attached to a message move into
 * the chat store, a message with images skips the (blind) orchestrator and goes
 * to the vision model, the chat serves its own images back, only upload paths
 * are accepted, and models get the most recent images inline.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createCore } from '../packages/core/dist/server/app';
import { defaultConfig, mergeConfig } from '../packages/core/dist/kernel/config';
import { toHistory, MAX_SENT_IMAGES } from '../packages/core/dist/chats/bridge';

const FAKE_CLAUDE = path.join(__dirname, 'fixtures', 'fake-claude.js');
const TOKEN = 'test-token-images-0123456789';
// A 1×1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

let core, stub, base, home;
/** Calls the orchestrator stand-in got (it should get none for image messages). */
let orchCalls = 0;
const auth = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
const api = async (p, init = {}) => {
  const res = await fetch(base + p, { ...init, headers: { ...auth, ...(init.headers ?? {}) } });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const upload = async (name, data) => {
  const res = await fetch(`${base}/v1/uploads?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/octet-stream' }, body: data });
  return (await res.json()).path;
};
const settle = async (id, n, ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) {
    const { body } = await api(`/noxio/chats/${id}`);
    if ((!body.running && body.messages.length >= n) || Date.now() > end) return body;
    await new Promise((r) => setTimeout(r, 50));
  }
};

beforeAll(async () => {
  stub = await new Promise((r) => {
    const srv = http.createServer((req, res) => {
      if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'orch' }] })); return; }
      req.resume();
      req.on('end', () => {
        orchCalls++;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: 'orch', choices: [{ index: 0, delta: { content: 'noxio here' }, finish_reason: 'stop' }] })}\n\n`);
        res.end('data: [DONE]\n\n');
      });
    });
    srv.listen(0, '127.0.0.1', () => r(srv));
  });
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'nx-img-'));
  const config = mergeConfig(defaultConfig(), {
    nodeId: 'test', server: { host: '127.0.0.1', port: 0 }, token: TOKEN,
    ollama: { url: 'http://127.0.0.1:9' },
    openaiCompat: [{ id: 'stub', url: `http://127.0.0.1:${stub.address().port}` }],
    claude: { enabled: true, command: process.execPath, commandArgs: [FAKE_CLAUDE], timeoutSeconds: 5 },
    // The vision model for image messages; Claude (the fake CLI) stands in for the PC model here.
    orchestrator: { model: 'stub/orch', autoPc: 'claude' },
  });
  process.env.FAKE_CLAUDE_MODE = 'ok';
  core = await createCore(config, home, { noActivity: true, log: () => {}, pollMs: 50 });
  base = `http://127.0.0.1:${core.servers[0].address().port}`;
});

afterAll(async () => {
  await core?.close();
  stub?.close();
});

describe('chat images', () => {
  let id, name;

  it('sends a message with an image to the vision model, not the orchestrator', async () => {
    id = (await api('/noxio/chats', { method: 'POST', body: '{}' })).body.id;
    const p = await upload('photo.png', PNG);
    const r = await api(`/noxio/chats/${id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'what is this', images: [p] }) });
    expect(r.status).toBe(202);
    const chat = await settle(id, 2);
    expect(orchCalls).toBe(0);
    expect(chat.responder).toBe('claude');
    name = chat.messages[0].images[0];
    expect(name).toMatch(/photo\.png$/);
    // The model is told an image is there (Claude's CLI gets text only, so it sees the note).
    expect(chat.messages[1]).toMatchObject({ by: 'claude', status: 'done' });
    expect(chat.messages[1].content).toContain('[1 image attached]');
    // The upload moved into the chat store.
    expect(fs.existsSync(p)).toBe(false);
    expect(fs.existsSync(path.join(home, 'chats', 'images', name))).toBe(true);
  });

  it('serves the chat its own images, with the token', async () => {
    const url = `${base}/noxio/chats/${id}/images/${encodeURIComponent(name)}`;
    expect((await fetch(url)).status).toBe(401);
    const res = await fetch(url, { headers: auth });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await res.arrayBuffer()).equals(PNG)).toBe(true);
    const other = (await api('/noxio/chats', { method: 'POST', body: '{}' })).body.id;
    expect((await fetch(`${base}/noxio/chats/${other}/images/${encodeURIComponent(name)}`, { headers: auth })).status).toBe(404);
  });

  it('takes an image with no text', async () => {
    const p = await upload('only.png', PNG);
    expect((await api(`/noxio/chats/${id}/messages`, { method: 'POST', body: JSON.stringify({ content: '', images: [p] }) })).status).toBe(202);
    const chat = await settle(id, 4);
    expect(chat.messages[2]).toMatchObject({ role: 'user', content: '' });
    expect(chat.messages[3].status).toBe('done');
  });

  it('only takes images the upload endpoint saved', async () => {
    const post = (images) => api(`/noxio/chats/${id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'x', images }) });
    const outside = path.join(home, 'secret.png');
    fs.writeFileSync(outside, PNG);
    expect((await post([outside])).status).toBe(400);
    expect((await post([path.join(home, 'uploads', '..', 'secret.png')])).status).toBe(400);
    expect((await post([await upload('notes.txt', Buffer.from('hi'))])).status).toBe(400);
    expect((await post(['a', 'b', 'c', 'd', 'e'])).status).toBe(400);
    expect(fs.existsSync(outside)).toBe(true);
  });

  it('removes a chat\'s images with the chat', async () => {
    expect((await api(`/noxio/chats/${id}`, { method: 'DELETE' })).body.deleted).toBe(true);
    expect(fs.existsSync(path.join(home, 'chats', 'images', name))).toBe(false);
  });
});

describe('toHistory with images', () => {
  const chat = {
    id: 'c', title: '', createdAt: 0, updatedAt: 0, responder: 'x',
    messages: [
      { id: '1', role: 'user', content: 'old ones', at: 0, images: ['a.png', 'b.png', 'c.png'] },
      { id: '2', role: 'assistant', content: 'ok', at: 0, status: 'done' },
      { id: '3', role: 'user', content: '', at: 0, images: ['d.png', 'e.png', 'f.png'] },
    ],
  };
  const until = { id: '4', role: 'assistant', content: '', at: 0 };

  it(`sends the last ${MAX_SENT_IMAGES} images inline and names the rest`, () => {
    const h = toHistory(chat, until, (n) => `data:image/png;base64,${n}`);
    expect(h[0].content[0].text).toBe('old ones\n\n[3 images attached; 1 shown]');
    expect(h[0].content.slice(1).map((p) => p.image_url.url)).toEqual(['data:image/png;base64,c.png']);
    expect(h[2].content[0].text).toBe('[3 images attached]');
    expect(h[2].content).toHaveLength(4);
  });

  it('gives a model without images (the orchestrator) only the notes', () => {
    const h = toHistory(chat, until);
    expect(h.map((m) => m.content)).toEqual(['old ones\n\n[3 images attached; not shown here]', 'ok', '[3 images attached; not shown here]']);
  });
});

describe('handed-off models', () => {
  it('are told they can only talk, where they run, and to point actions at @noxio', async () => {
    const { handedOffPrompt } = await import('../packages/core/dist/chats/bridge');
    const p = handedOffPrompt('qwen3.6-35b-heretic@xwin');
    expect(p).toContain("running on the PC system 'xwin'");
    expect(p).toMatch(/no tools/);
    expect(p).toContain('@noxio');
    expect(handedOffPrompt('claude')).toContain('Claude, reached through the hub');
  });
});
