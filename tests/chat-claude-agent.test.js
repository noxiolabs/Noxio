/**
 * @file chat-claude-agent.test.js
 * @description Claude as a full agent on the chat page, with a fake CLI that
 * speaks the stdio permission protocol: one Claude Code session per chat
 * (created, then resumed), runs in the configured folder, earlier messages from
 * other models are passed on, edits/commands wait for Approve or Deny in the
 * chat, stale answers are refused, and Stop ends a waiting turn.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createCore } from '../packages/core/dist/server/app';
import { defaultConfig, mergeConfig } from '../packages/core/dist/kernel/config';
import { describeApproval } from '../packages/core/dist/chats/claude-agent';

const FAKE = path.join(__dirname, 'fixtures', 'fake-claude-agent.js');
const TOKEN = 'test-token-agent-0123456789';
let core, stub, base, workDir, logFile;
const auth = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
const api = async (p, init = {}) => {
  const res = await fetch(base + p, { ...init, headers: { ...auth, ...(init.headers ?? {}) } });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const calls = () => fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const until = async (fn, ms = 8000) => {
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
  stub = await new Promise((r) => {
    const srv = http.createServer((req, res) => {
      if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'orch' }] })); return; }
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: 'orch', choices: [{ index: 0, delta: { content: 'noxio here' }, finish_reason: 'stop' }] })}\n\n`);
        res.end('data: [DONE]\n\n');
      });
    });
    srv.listen(0, '127.0.0.1', () => r(srv));
  });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nx-agent-'));
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nx-agent-work-'));
  logFile = path.join(home, 'agent.log');
  process.env.FAKE_AGENT_LOG = logFile;
  core = await createCore(mergeConfig(defaultConfig(), {
    nodeId: 'test', server: { host: '127.0.0.1', port: 0 }, token: TOKEN,
    ollama: { url: 'http://127.0.0.1:9' },
    openaiCompat: [{ id: 'stub', url: `http://127.0.0.1:${stub.address().port}` }],
    claude: { enabled: true, command: process.execPath, commandArgs: [FAKE], timeoutSeconds: 5, agentDir: workDir },
    orchestrator: { model: 'stub/orch' },
  }), home, { noActivity: true, log: () => {}, pollMs: 50 });
  base = `http://127.0.0.1:${core.servers[0].address().port}`;
});

afterAll(async () => {
  await core?.close();
  stub?.close();
});

describe('Claude as an agent in chats', () => {
  let id;

  it('passes on earlier messages, runs in the work folder and starts a session for the chat', async () => {
    id = (await api('/noxio/chats', { method: 'POST', body: '{}' })).body.id;
    await say(id, 'hello there');
    await settle(id, 2);
    await say(id, '@claude what did noxio say?');
    const chat = await settle(id, 4);
    expect(chat.responder).toBe('claude');
    expect(chat.messages[3]).toMatchObject({ by: 'claude', status: 'done' });
    const c = calls().at(-1);
    expect(c.cwd).toBe(fs.realpathSync(workDir));
    expect(c.args).toContain('--session-id');
    expect(c.args).toEqual(expect.arrayContaining(['--permission-prompt-tool', 'stdio']));
    expect(c.prompt).toContain('Earlier in this Noxio chat');
    expect(c.prompt).toContain('noxio here');
    expect(c.prompt).toMatch(/what did noxio say\?$/);
    expect(chat.claudeSession).toBe(c.args[c.args.indexOf('--session-id') + 1]);
  });

  it('resumes the same session for follow-ups, sending only the new message', async () => {
    const before = (await chatOf(id)).claudeSession;
    await say(id, 'and now?');
    const chat = await settle(id, 6);
    expect(chat.messages[5].content).toMatch(/and now\? \(resumed\)$/);
    const c = calls().at(-1);
    expect(c.args[c.args.indexOf('--resume') + 1]).toBe(before);
    expect(c.prompt).toBe('and now?');
  });

  it('waits for Approve before an edit or command, and reports it', async () => {
    await say(id, 'EDIT the notes');
    const waiting = await until(async () => (await chatOf(id)).messages[7]?.permission);
    expect(waiting).toMatchObject({ id: 'req-1', title: 'Run: Add a line to notes.txt', detail: 'echo hi >> notes.txt' });
    expect((await api(`/noxio/chats/${id}/permission`, { method: 'POST', body: JSON.stringify({ id: 'nope', allow: true }) })).status).toBe(409);
    expect((await api(`/noxio/chats/${id}/permission`, { method: 'POST', body: JSON.stringify({ id: 'req-1', allow: true }) })).status).toBe(200);
    const chat = await settle(id, 8);
    expect(chat.messages[7]).toMatchObject({ content: 'edit allowed', status: 'done' });
    expect(chat.messages[7].permission).toBeUndefined();
    expect(chat.messages[7].steps).toEqual(['$ echo hi >> notes.txt', '✓ approved: Run: Add a line to notes.txt']);
  });

  it('tells Claude when the user denies it', async () => {
    await say(id, 'EDIT again');
    await until(async () => (await chatOf(id)).messages[9]?.permission);
    await api(`/noxio/chats/${id}/permission`, { method: 'POST', body: JSON.stringify({ id: 'req-1', allow: false }) });
    const chat = await settle(id, 10);
    expect(chat.messages[9].content).toBe('edit denied: The user denied this in the Noxio chat.');
  });

  it('Stop ends a turn that is waiting for an answer', async () => {
    await say(id, 'EDIT once more');
    await until(async () => (await chatOf(id)).messages[11]?.permission);
    await api(`/noxio/chats/${id}/stop`, { method: 'POST' });
    const chat = await settle(id, 12);
    expect(chat.messages[11]).toMatchObject({ status: 'stopped' });
    expect(chat.messages[11].permission).toBeUndefined();
  });
});

describe('describeApproval', () => {
  it('shows edits as old → new and new files by content', () => {
    expect(describeApproval('Edit', { file_path: '/a.ts', old_string: 'x = 1', new_string: 'x = 2' })).toEqual({ title: 'Edit /a.ts', detail: '- x = 1\n+ x = 2' });
    expect(describeApproval('Write', { file_path: '/b.md', content: 'hi' })).toEqual({ title: 'Write /b.md', detail: 'hi' });
  });
});

describe('Auto mode for Claude sessions', () => {
  it('runs Claude\'s requests through the same check (here the reviewer is unavailable, so it asks)', async () => {
    const id = (await api('/noxio/chats', { method: 'POST', body: JSON.stringify({ responder: 'claude', auto: true }) })).body.id;
    await say(id, 'EDIT with auto on');
    const perm = await until(async () => (await chatOf(id)).messages[1]?.permission, 15000);
    expect(perm.reason).toMatch(/^Auto mode asks you: /);
    await api(`/noxio/chats/${id}/permission`, { method: 'POST', body: JSON.stringify({ id: perm.id, allow: true }) });
    const chat = await settle(id, 2);
    expect(chat.messages[1].content).toBe('edit allowed');
  });
});

describe('fact check for Claude', () => {
  it('flags details its tools never returned, and accepts the ones they did', async () => {
    const id = (await api('/noxio/chats', { method: 'POST', body: JSON.stringify({ responder: 'claude' }) })).body.id;
    await say(id, 'CONTACT email of the shop?');
    const m = (await settle(id, 2)).messages[1];
    expect(m.unverified).toEqual(['hi@shop.in']);
    expect(m.content).toMatch(/^Email hello@shop\.in or hi@shop\.in\.\n\n---\n⚠ Not found/);
  });
});
