/**
 * @file task-runner.test.js
 * @description Task jobs (the try-and-fail loop) end to end against a scripted
 * stand-in model: write → check fails → fix → check passes; a stuck model that
 * gets a hint from (fake) Claude and then passes; tasks refused where they are
 * off; and the work folder can't be escaped.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createCore } from '../packages/core/dist/server/app';
import { defaultConfig, mergeConfig } from '../packages/core/dist/kernel/config';
import { safePath, runCheck } from '../packages/core/dist/tasks/runner';

const FAKE_CLAUDE = path.join(__dirname, 'fixtures', 'fake-claude.js');
const TOKEN = 'test-token-0123456789abcdef';
const BUGGY = 'module.exports = (a, b) => a - b;\n';
const FIXED = 'module.exports = (a, b) => a + b;\n';
const CHECK = `node -e "process.exit(require('./add.js')(2, 3) === 5 ? 0 : 1)"`;

/**
 * Scripted model (OpenAI-compatible, streaming tool calls):
 *  - 'fixer':    writes the buggy file, checks, sees the failure, writes the fix, checks.
 *  - 'stubborn': keeps writing the buggy file, unless the prompt carries a hint.
 */
let flakyFailed = false;
function startModel() {
  const call = (name, args) => ({ id: `c${Math.random().toString(36).slice(2, 7)}`, type: 'function', function: { name, arguments: JSON.stringify(args) } });
  const decide = (model, messages) => {
    const tools = messages.filter((m) => m.role === 'tool');
    const lastTool = tools[tools.length - 1];
    const hinted = messages.some((m) => m.role === 'user' && String(m.content).includes('Hints from'));
    if (!tools.length) return call('write_file', { path: 'add.js', content: model === 'fixer' || hinted ? (model === 'fixer' ? BUGGY : FIXED) : BUGGY });
    if (lastTool.content === 'ok') return call('run_check', {});
    if (/exit code 1/.test(lastTool.content)) return call('write_file', { path: 'add.js', content: model === 'fixer' ? FIXED : BUGGY });
    return call('give_up', { reason: 'confused' });
  };
  const srv = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'fixer' }, { id: 'stubborn' }, { id: 'flaky' }] }));
      return;
    }
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const b = JSON.parse(body);
      if (b.model === 'flaky' && !flakyFailed) {
        flakyFailed = true;
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'llama-server returned invalid tool call arguments for "write_file": unexpected end of JSON input' } }));
        return;
      }
      if (b.model === 'flaky') b.model = 'fixer';
      const c = decide(b.model, b.messages);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (delta, finish = null) => res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: b.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      send({ tool_calls: [{ index: 0, id: c.id, type: 'function', function: { name: c.function.name, arguments: c.function.arguments } }] });
      send({}, 'tool_calls');
      res.end('data: [DONE]\n\n');
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv)));
}

let core;
let model;
let base;
let home;
const api = async (p, init = {}) => {
  const res = await fetch(base + p, { ...init, headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' } });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const waitJob = async (id, ms = 20000) => {
  const end = Date.now() + ms;
  for (;;) {
    const { body } = await api(`/noxio/jobs/${id}`);
    if (['done', 'failed', 'cancelled'].includes(body.status) || Date.now() > end) return body;
    await new Promise((r) => setTimeout(r, 100));
  }
};

beforeAll(async () => {
  model = await startModel();
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'nx-task-'));
  const config = mergeConfig(defaultConfig(), {
    nodeId: 'lab',
    server: { host: '127.0.0.1', port: 0 },
    token: TOKEN,
    ollama: { url: 'http://127.0.0.1:9' },
    openaiCompat: [{ id: 'stub', url: `http://127.0.0.1:${model.address().port}` }],
    claude: { enabled: true, command: process.execPath, commandArgs: [FAKE_CLAUDE], timeoutSeconds: 5 },
    tasks: { enabled: true },
  });
  process.env.FAKE_CLAUDE_MODE = 'ok';
  core = await createCore(config, home, { noActivity: true, log: () => {}, pollMs: 100 });
  base = `http://127.0.0.1:${core.servers[0].address().port}`;
});

afterAll(async () => {
  await core?.close();
  model?.close();
});

describe('task jobs', () => {
  it('loops until the check passes and returns the files', async () => {
    const { status, body } = await api('/noxio/jobs', {
      method: 'POST',
      body: JSON.stringify({ model: 'stub/fixer', task: { instructions: 'make add.js add two numbers', check: CHECK, escalate: 0 } }),
    });
    expect(status).toBe(201);
    const job = await waitJob(body.id);
    expect(job.status).toBe('done');
    expect(job.taskResult.passed).toBe(true);
    expect(job.taskResult.attempts).toBe(2);
    expect(job.taskResult.files['add.js']).toBe(FIXED);
    expect(job.text).toMatch(/^PASSED after 2 check runs/);
    // The work folder is per job, under the core's home.
    expect(fs.readFileSync(path.join(home, 'work', body.id, 'add.js'), 'utf8')).toBe(FIXED);
  });

  it('asks Claude for a hint when stuck, then tries again', async () => {
    const { body } = await api('/noxio/jobs', {
      method: 'POST',
      body: JSON.stringify({ model: 'stub/stubborn', task: { instructions: 'make add.js add two numbers', check: CHECK, maxAttempts: 2, escalate: 1 } }),
    });
    const job = await waitJob(body.id);
    expect(job.status).toBe('done');
    expect(job.task.hints).toHaveLength(1);
    expect(job.taskResult.passed).toBe(true);
    const { body: ev } = await api(`/noxio/jobs/${body.id}/events?after=0`).catch(() => ({ body: null }));
    void ev;
  });

  it('reports "not passed" (not a failure) when hints are used up', async () => {
    const { body } = await api('/noxio/jobs', {
      method: 'POST',
      body: JSON.stringify({ model: 'stub/stubborn', task: { instructions: 'make add.js add two numbers', check: CHECK, maxAttempts: 2, escalate: 0 } }),
    });
    const job = await waitJob(body.id);
    expect(job.status).toBe('done');
    expect(job.taskResult.passed).toBe(false);
    expect(job.text).toMatch(/^NOT PASSED \(2 check runs\)/);
    expect(job.text).toContain('last check output');
  });

  it('lets the model retry after the engine rejects a broken tool call', async () => {
    const { body } = await api('/noxio/jobs', { method: 'POST', body: JSON.stringify({ model: 'stub/flaky', task: { instructions: 'make add.js add two numbers', check: CHECK, escalate: 0 } }) });
    const job = await waitJob(body.id);
    expect(job.status).toBe('done');
    expect(job.taskResult.passed).toBe(true);
  });

  it('validates the task', async () => {
    const r = await api('/noxio/jobs', { method: 'POST', body: JSON.stringify({ model: 'stub/fixer', task: { instructions: 'x' } }) });
    expect(r.status).toBe(400);
    expect(r.body.error.message).toMatch(/task.check is required/);
  });

  it('is refused on a machine where tasks are off', async () => {
    const off = await createCore(mergeConfig(defaultConfig(), {
      nodeId: 'main', server: { host: '127.0.0.1', port: 0 }, token: TOKEN, ollama: { url: 'http://127.0.0.1:9' },
      openaiCompat: [{ id: 'stub', url: `http://127.0.0.1:${model.address().port}` }], claude: { enabled: false },
    }), fs.mkdtempSync(path.join(os.tmpdir(), 'nx-task-off-')), { noActivity: true, log: () => {} });
    try {
      const res = await fetch(`http://127.0.0.1:${off.servers[0].address().port}/noxio/jobs`, {
        method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'stub/fixer', task: { instructions: 'x', check: 'true' } }),
      });
      expect(res.status).toBe(403);
    } finally {
      await off.close();
    }
  });
});

describe('task jobs on a node', () => {
  it('asks Claude exactly once when a remote task is stuck (regression: the hub re-followed the finished round and asked ~40 times)', async () => {
    const nodeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'nx-task-node-'));
    const node = await createCore(mergeConfig(defaultConfig(), {
      nodeId: 'lab2', server: { host: '127.0.0.1', port: 0 }, token: 'node-token-0123456789abc', ollama: { url: 'http://127.0.0.1:9' },
      openaiCompat: [{ id: 'stub', url: `http://127.0.0.1:${model.address().port}` }], claude: { enabled: false }, tasks: { enabled: true },
    }), nodeHome, { noActivity: true, log: () => {}, pollMs: 100 });
    const log = path.join(nodeHome, 'claude-calls.log');
    process.env.FAKE_CLAUDE_LOG = log;
    const hub = await createCore(mergeConfig(defaultConfig(), {
      nodeId: 'hub', server: { host: '127.0.0.1', port: 0 }, token: TOKEN, ollama: { url: 'http://127.0.0.1:9' },
      claude: { enabled: true, command: process.execPath, commandArgs: [FAKE_CLAUDE], timeoutSeconds: 5 },
      nodes: [{ id: 'lab2', url: `http://127.0.0.1:${node.servers[0].address().port}`, token: 'node-token-0123456789abc' }],
    }), fs.mkdtempSync(path.join(os.tmpdir(), 'nx-task-hub-')), { noActivity: true, log: () => {}, pollMs: 50 });
    try {
      const hb = `http://127.0.0.1:${hub.servers[0].address().port}`;
      const h = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
      const job = await (await fetch(`${hb}/noxio/jobs`, { method: 'POST', headers: h, body: JSON.stringify({
        model: 'stub/stubborn@lab2', task: { instructions: 'make add.js add two numbers', check: CHECK, maxAttempts: 2, escalate: 1 },
      }) })).json();
      let j;
      for (let i = 0; i < 300; i++) {
        j = await (await fetch(`${hb}/noxio/jobs/${job.id}`, { headers: h })).json();
        if (['done', 'failed', 'cancelled'].includes(j.status)) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      await new Promise((r) => setTimeout(r, 500)); // let any stray escalation show up
      expect(j.status).toBe('done');
      expect(j.task.hints).toHaveLength(1);
      expect(j.taskResult.passed).toBe(true);
      expect(fs.readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(1);
    } finally {
      delete process.env.FAKE_CLAUDE_LOG;
      await hub.close();
      await node.close();
    }
  }, 30000);
});

describe('work folder', () => {
  it("can't be escaped", () => {
    const dir = path.join(os.tmpdir(), 'nx-wd');
    expect(safePath(dir, 'src/a.js')).toBe(path.join(dir, 'src', 'a.js'));
    expect(() => safePath(dir, '../x')).toThrow(/inside/);
    expect(() => safePath(dir, '/etc/passwd')).toThrow(/relative/);
    expect(() => safePath(dir, 'C:\\Windows\\x')).toThrow(/relative/);
    expect(() => safePath(dir, '.git/config')).toThrow(/off limits/);
    expect(() => safePath(dir, '')).toThrow();
  });

  it('times out a check that hangs', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nx-chk-'));
    const r = await runCheck(`node -e "setTimeout(()=>{}, 60000)"`, dir, 500);
    expect(r.timedOut).toBe(true);
    expect(r.code).toBeNull();
  });
});
