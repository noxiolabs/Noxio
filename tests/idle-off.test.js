/**
 * @file idle-off.test.js
 * @description Slot idleOff: the hub shuts the PC down after it sits idle on a
 * listed system, and never while it is used, busy or unclear.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { JobManager } from '../packages/core/dist/jobs/manager.js';
import { JobStore } from '../packages/core/dist/jobs/store.js';
import { defaultConfig } from '../packages/core/dist/kernel/config.js';

const idleStatus = (over = {}) => ({
  nodeId: 'xwin', version: 't', jobs: { running: 0, queued: 0 }, allowUncensored: true, keepAwake: false,
  activity: { gpu: { util: 0, utilAvg: 0, memUsedMB: 0, memTotalMB: 16000 }, userIdleSeconds: 2592000 }, ...over,
});

function setup(status, systems = ['xwin', 'xubuntu']) {
  const cfg = defaultConfig();
  cfg.nodes = [{ id: 'xwin', url: 'http://127.0.0.1:1', token: 'x'.repeat(32), slot: 'pc' }, { id: 'main', url: 'http://127.0.0.1:2', token: 'x'.repeat(32), slot: 'pc' }];
  cfg.slots = [{ id: 'pc', power: 'sim', idleOff: { systems, minutes: 20 } }];
  const store = new JobStore(fs.mkdtempSync(path.join(os.tmpdir(), 'idleoff-')));
  const m = new JobManager(cfg, store, { get: () => undefined }, {});
  const pc = { id: 'sim', systems: ['main', 'xwin', 'xubuntu'], state: 'xwin', offs: 0,
    async status() { return this.state; }, async powerOn() {}, async switchTo() {}, async powerOff() { this.offs++; this.state = 'off'; } };
  m.addPowerController(pc);
  for (const n of m.nodes.values()) n.status = async () => status();
  const slot = m.slots.get('pc');
  const check = async (t) => { slot.powerCheckedAt = 0; m.nodePollAt?.clear?.(); await m.idleOffCheck(slot, 1e12 + t); await new Promise((r) => setImmediate(r)); };
  return { m, pc, slot, check };
}

describe('slot idleOff', () => {
  it('shuts down only after the full idle time', async () => {
    const { pc, check } = setup(() => idleStatus());
    await check(0);
    await check(19 * 60_000);
    expect(pc.offs).toBe(0);
    await check(20 * 60_000);
    expect(pc.offs).toBe(1);
  });

  it('never while someone is using it, a job or download runs, the GPU is busy, or activity is unknown', async () => {
    for (const over of [
      { activity: { gpu: null, userIdleSeconds: 30 } },
      { activity: { gpu: null, userIdleSeconds: null } },
      { jobs: { running: 1, queued: 0 } },
      { jobs: { running: 0, queued: 2 } },
      { keepAwake: true },
      { activity: { gpu: { util: 90, utilAvg: 80, memUsedMB: 1, memTotalMB: 2 }, userIdleSeconds: 99999 } },
      // A download or copy that isn't a Noxio job (Ollama pull, torrent, scp to LAB), or a busy CPU.
      { activity: { gpu: null, net: { rxKBps: 12000, txKBps: 40 }, userIdleSeconds: 99999 } },
      { activity: { gpu: null, cpu: { util: 95, utilAvg: 90 }, userIdleSeconds: 99999 } },
    ]) {
      const { pc, check } = setup(() => idleStatus(over));
      await check(0); await check(60 * 60_000);
      expect(pc.offs, JSON.stringify(over)).toBe(0);
    }
  });

  it('still shuts down with only background chatter on the network', async () => {
    const { pc, check } = setup(() => idleStatus({ activity: { gpu: null, net: { rxKBps: 3, txKBps: 2 }, cpu: { util: 4, utilAvg: 3 }, userIdleSeconds: 99999 } }));
    await check(0); await check(20 * 60_000);
    expect(pc.offs).toBe(1);
  });

  it('starts the clock again after any activity', async () => {
    let s = idleStatus();
    const { pc, check } = setup(() => s);
    await check(0);
    s = idleStatus({ activity: { gpu: null, userIdleSeconds: 5 } });
    await check(15 * 60_000);
    s = idleStatus();
    await check(16 * 60_000);
    await check(30 * 60_000);
    expect(pc.offs).toBe(0);
    await check(36 * 60_000);
    expect(pc.offs).toBe(1);
  });

  it('leaves systems that are not listed (main) alone', async () => {
    const { pc, check } = setup(() => idleStatus());
    pc.state = 'main';
    await check(0); await check(120 * 60_000);
    expect(pc.offs).toBe(0);
  });
});
