/**
 * @file slot-policy.test.js
 * @description Rules for a machine that runs one system at a time (the PC):
 * batching without starvation, never switching while the user or the GPU is
 * busy, asking when activity is unknown, approvals, booting when off.
 */

import { describe, it, expect } from 'vitest';
import { decideSlot, busyWith } from '../packages/core/dist/jobs/slot-policy';
import { parseProcNetDev, parseNetstatE } from '../packages/core/dist/nodes/activity';

const cfg = { id: 'pc', power: 'sim', userIdleSeconds: 600 };
const job = (id, node, createdAt, extra = {}) => ({ id, node, createdAt, status: 'queued', priority: 'normal', ...extra });
const idleNode = (id, extra = {}) => ({ id, reachable: true, running: 0, capacity: 1, gpuUtilAvg: 0, userIdleSeconds: 3600, ...extra });
const base = (over) => ({ now: 1000, jobs: [], power: 'xubuntu', transitioning: false, active: idleNode('xubuntu'), batch: null, cfg, hasPower: true, ...over });

describe('decideSlot', () => {
  it('is idle with no jobs', () => {
    expect(decideSlot(base()).type).toBe('idle');
  });

  it('runs jobs for the running system', () => {
    const a = decideSlot(base({ jobs: [job('a', 'xubuntu', 10)] }));
    expect(a).toMatchObject({ type: 'dispatch', jobIds: ['a'] });
  });

  it('boots the PC into the system of the oldest job when it is off', () => {
    const a = decideSlot(base({ power: 'off', active: undefined, jobs: [job('b', 'xwin', 20), job('a', 'xubuntu', 10)] }));
    expect(a).toMatchObject({ type: 'power-on', system: 'xubuntu' });
  });

  it('does not boot when autoPowerOn is false', () => {
    const a = decideSlot(base({ power: 'off', active: undefined, cfg: { ...cfg, autoPowerOn: false }, jobs: [job('a', 'xwin', 10)] }));
    expect(a.type).toBe('wait');
  });

  it('queues a job for another system behind the running Noxio job', () => {
    const a = decideSlot(base({
      jobs: [job('a', 'xubuntu', 10, { status: 'running' }), job('b', 'xwin', 20)],
      active: idleNode('xubuntu', { running: 1 }),
      batch: { system: 'xubuntu', startedAt: 15 },
    }));
    expect(a.type).toBe('wait');
    expect(a.reasons.b).toMatch(/waiting for xubuntu to finish 1 job/);
  });

  it('regression: a later job for the running system does not jump ahead of a waiting system', () => {
    // A (xubuntu) ran in a batch started at t=15; B (xwin) queued at 20; C (xubuntu) at 30.
    const batch = { system: 'xubuntu', startedAt: 15 };
    const whileRunning = decideSlot(base({
      jobs: [job('a', 'xubuntu', 10, { status: 'running' }), job('b', 'xwin', 20), job('c', 'xubuntu', 30)],
      active: idleNode('xubuntu', { running: 1 }), batch,
    }));
    expect(whileRunning.type).toBe('wait');
    expect(whileRunning.batch).toEqual(batch); // the batch must survive the wait

    const afterA = decideSlot(base({ jobs: [job('b', 'xwin', 20), job('c', 'xubuntu', 30)], batch: whileRunning.batch }));
    expect(afterA).toMatchObject({ type: 'switch', system: 'xwin' });
  });

  it('batches: jobs queued before the batch began all run before switching', () => {
    const batch = { system: 'xubuntu', startedAt: 50 };
    const a = decideSlot(base({ jobs: [job('x', 'xwin', 20), job('c', 'xubuntu', 30), job('d', 'xubuntu', 40)], batch }));
    expect(a).toMatchObject({ type: 'dispatch', jobIds: ['c'] });
  });

  it('keeps running the current system while nobody else waits', () => {
    const a = decideSlot(base({ jobs: [job('c', 'xubuntu', 900)], batch: { system: 'xubuntu', startedAt: 15 } }));
    expect(a).toMatchObject({ type: 'dispatch', jobIds: ['c'] });
  });

  it('never switches while the user is active', () => {
    const a = decideSlot(base({ jobs: [job('b', 'xwin', 20)], active: idleNode('xubuntu', { userIdleSeconds: 30 }) }));
    expect(a.type).toBe('wait');
    expect(a.reasons.b).toMatch(/you're using the PC/);
  });

  it('never switches while the GPU is busy with something the user started', () => {
    const a = decideSlot(base({ jobs: [job('b', 'xwin', 20)], active: idleNode('xubuntu', { gpuUtilAvg: 85 }) }));
    expect(a.type).toBe('wait');
    expect(a.reasons.b).toMatch(/GPU on xubuntu is busy \(85%\)/);
  });

  it('asks (needs approval) when it cannot tell whether the user is there', () => {
    const a = decideSlot(base({ jobs: [job('b', 'xwin', 20)], active: idleNode('xubuntu', { userIdleSeconds: null }) }));
    expect(a.type).toBe('wait');
    expect(a.approvals.b).toMatch(/can't tell if you're using it/);
  });

  it('asks when the running system has no Noxio at all (main while gaming)', () => {
    const a = decideSlot(base({ power: 'main', active: undefined, jobs: [job('b', 'xwin', 20)] }));
    expect(a.type).toBe('wait');
    expect(a.approvals.b).toMatch(/Switch to xwin/);
  });

  it("switches without asking when unknown activity is configured as 'idle'", () => {
    const a = decideSlot(base({ cfg: { ...cfg, unknownActivity: 'idle' }, power: 'main', active: undefined, jobs: [job('b', 'xwin', 20)] }));
    expect(a).toMatchObject({ type: 'switch', system: 'xwin' });
  });

  it('urgent jobs ask instead of waiting silently while the user is active', () => {
    const a = decideSlot(base({ jobs: [job('b', 'xwin', 20, { priority: 'urgent' })], active: idleNode('xubuntu', { userIdleSeconds: 10 }) }));
    expect(a.approvals.b).toMatch(/Switch to xwin anyway\?/);
  });

  it('an approved job switches even while the user is active', () => {
    const a = decideSlot(base({ jobs: [job('b', 'xwin', 20, { approved: true })], active: idleNode('xubuntu', { userIdleSeconds: 10 }) }));
    expect(a).toMatchObject({ type: 'switch', system: 'xwin' });
  });

  it('an approved job still waits for running Noxio jobs', () => {
    const a = decideSlot(base({
      jobs: [job('a', 'xubuntu', 10, { status: 'running' }), job('b', 'xwin', 20, { approved: true })],
      active: idleNode('xubuntu', { running: 1 }),
    }));
    expect(a.type).toBe('wait');
  });

  it('waits while a power action is in progress', () => {
    const a = decideSlot(base({ transitioning: true, jobs: [job('b', 'xwin', 20)] }));
    expect(a.type).toBe('wait');
  });

  it("waits when the running system's Noxio is not answering", () => {
    const a = decideSlot(base({ jobs: [job('a', 'xubuntu', 10)], active: idleNode('xubuntu', { reachable: false }) }));
    expect(a.type).toBe('wait');
    expect(a.reasons.a).toMatch(/isn't answering/);
  });

  it('fills the node up to its capacity', () => {
    const a = decideSlot(base({ jobs: [job('a', 'xubuntu', 10), job('b', 'xubuntu', 11), job('c', 'xubuntu', 12)], active: idleNode('xubuntu', { capacity: 2 }) }));
    expect(a).toMatchObject({ type: 'dispatch', jobIds: ['a', 'b'] });
  });
});

describe('busy besides Noxio jobs', () => {
  it('does not switch away while the machine is downloading or the CPU is busy', () => {
    for (const load of [{ netKBps: 8000 }, { cpuUtilAvg: 85 }]) {
      const a = decideSlot(base({ jobs: [job('b', 'xwin', 20)], active: idleNode('xubuntu', load) }));
      expect(a.type, JSON.stringify(load)).toBe('wait');
      expect(Object.values(a.reasons).join(' ')).toMatch(/moving data|CPU/);
    }
    expect(decideSlot(base({ jobs: [job('b', 'xwin', 20)], active: idleNode('xubuntu', { netKBps: 20, cpuUtilAvg: 5 }) })).type).toBe('switch');
  });

  it('names what is busy, with configurable limits', () => {
    expect(busyWith(cfg, { gpuUtilAvg: 5, netKBps: 2048, cpuUtilAvg: 10 }, 'xwin')).toEqual(['xwin is moving data (2.0 MB/s: a download, copy or sync)']);
    expect(busyWith({ ...cfg, netBusyKBps: 5000 }, { netKBps: 2048 }, 'xwin')).toEqual([]);
    expect(busyWith(cfg, { gpuUtilAvg: null, netKBps: null, cpuUtilAvg: null }, 'xwin')).toEqual([]);
  });
});

describe('network counters', () => {
  it('reads /proc/net/dev without loopback', () => {
    const t = `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 9999999     100    0    0    0     0          0         0  9999999     100    0    0    0     0       0          0
enp14s0: 1000      10    0    0    0     0          0         0     500      5    0    0    0     0       0          0
  wlp15s0: 2000      20    0    0    0     0          0         0     700      7    0    0    0     0       0          0
`;
    expect(parseProcNetDev(t)).toEqual({ rx: 3000, tx: 1200 });
  });
  it('reads Windows netstat -e', () => {
    const t = `Interface Statistics\r\n\r\n                           Received            Sent\r\n\r\nBytes                    1234567890      987654321\r\nUnicast packets             1000            2000\r\n`;
    expect(parseNetstatE(t)).toEqual({ rx: 1234567890, tx: 987654321 });
  });
});

