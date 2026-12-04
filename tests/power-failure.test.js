/**
 * @file power-failure.test.js
 * @description When the hub can't switch the PC (e.g. the firmware lost the
 * other system's boot entry), requests must not wait forever: an interactive
 * request fails with the error after the first failed switch, while a
 * background job keeps waiting (with the error and retry time as its reason)
 * for a few more tries.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createCore } from '../packages/core/dist/server/app';
import { defaultConfig, mergeConfig } from '../packages/core/dist/kernel/config';

const TOKEN = 'test-token-power-0123456789';
const NODE_TOKEN = 'node-token-power-0123456789';

let hub;
let switches = 0;
const sim = {
  id: 'sim', systems: ['main', 'lab'], state: 'main',
  async status() { return this.state; },
  async powerOn(s) { this.state = s; },
  async switchTo() { switches++; throw new Error('expected exactly 1 firmware entry for bootmgfw.efi, found 0'); },
};
const msgs = [{ role: 'user', content: 'hi' }];
const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
};

beforeAll(async () => {
  hub = await createCore(mergeConfig(defaultConfig(), {
    nodeId: 'hub', server: { host: '127.0.0.1', port: 0 }, token: TOKEN, ollama: { url: 'http://127.0.0.1:9' },
    claude: { enabled: false },
    nodes: [
      { id: 'main', url: 'http://127.0.0.1:9', token: NODE_TOKEN, slot: 'pc', allowUncensored: false },
      { id: 'lab', url: 'http://127.0.0.1:9', token: NODE_TOKEN, slot: 'pc', allowUncensored: true, defaultModel: 'big' },
    ],
    slots: [{ id: 'pc', power: 'sim', userIdleSeconds: 600 }],
  }), fs.mkdtempSync(path.join(os.tmpdir(), 'nx-power-')), { noActivity: true, log: () => {}, pollMs: 25 });
  hub.manager.addPowerController(sim);
  // main is up and nobody is using it, so the hub may switch the PC without asking.
  hub.manager.nodes.get('main').status = async () => ({
    nodeId: 'main', version: 't', jobs: { running: 0, queued: 0 }, allowUncensored: false, keepAwake: false,
    activity: { gpu: null, userIdleSeconds: 99999 },
  });
});

afterAll(async () => {
  await hub?.close();
});

describe('a PC switch that keeps failing', () => {
  it('fails an interactive request after the first failed switch, with the reason', async () => {
    const job = await hub.manager.submit({ model: 'big@lab', messages: msgs, background: false, origin: 'opencode' });
    const done = await until(() => { const j = hub.manager.store.get(job.id); return j?.status === 'failed' ? j : null; });
    expect(done).toBeTruthy();
    expect(done.error).toMatch(/couldn't switch the PC: expected exactly 1 firmware entry.*tried 1×/);
    expect(switches).toBe(1);
  });

  it('keeps a background job waiting, showing the error and when it retries', async () => {
    const job = await hub.manager.submit({ model: 'big@lab', messages: msgs, background: true, origin: 'test' });
    const j = await until(() => { const x = hub.manager.store.get(job.id); return x && /retrying at/.test(x.reason ?? '') ? x : null; });
    expect(j).toBeTruthy();
    expect(j.status).toBe('waiting');
    expect(j.reason).toMatch(/couldn't switch the PC/);
  });
});

describe('switching to the system the PC is already on', () => {
  it('does nothing (no restart) when the PC is already there', async () => {
    sim.state = 'main';
    const before = switches;
    const r = await hub.manager.powerAction('pc', 'switch', 'main');
    expect(r).toMatchObject({ ok: true, state: 'main', message: 'already on: main' });
    expect(switches).toBe(before);
  });

  it('starts the PC in that system when it is off', async () => {
    sim.state = 'off';
    const before = switches;
    const r = await hub.manager.powerAction('pc', 'switch', 'lab');
    expect(r).toMatchObject({ ok: true, state: 'off', message: 'starting the PC in lab' });
    expect(await until(() => sim.state === 'lab')).toBe(true);
    expect(switches).toBe(before);
  });

  it('asks which system when none is given', async () => {
    const r = await hub.manager.powerAction('pc', 'switch');
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/which system/);
  });
});
