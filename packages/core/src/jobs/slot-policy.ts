/**
 * @file slot-policy.ts
 * @description Decides what a slot (a machine that runs one system at a time,
 * like the PC: main | xwin | xubuntu) should do next. Pure: same input, same
 * answer, so every rule is unit-tested without a real PC.
 *
 * Rules:
 * 1. Jobs for the running system start (up to the node's capacity).
 * 2. Batching without starvation: when another system has jobs waiting, the
 *    running system only finishes its current batch (jobs queued before the
 *    batch began). Then the system with the oldest waiting job gets its turn.
 * 3. A switch happens only when the running system is idle: no Noxio jobs on
 *    it, its GPU isn't busy with something the user started, and the user
 *    hasn't touched it for `userIdleSeconds`. Until then jobs wait, with the
 *    reason in plain words.
 * 4. If the node can't tell whether the user is there, the hub asks
 *    (needs-approval) unless the slot is configured `unknownActivity: 'idle'`.
 *    Urgent jobs also ask instead of waiting. An approved job overrides the
 *    user/GPU checks but never kills running Noxio jobs.
 * 5. A machine that's off is booted into the system of the oldest job
 *    (if autoPowerOn).
 */

import type { SlotConfig } from '../kernel/config';

export interface SlotJob {
  id: string;
  node: string;
  createdAt: number;
  status: 'queued' | 'waiting' | 'needs-approval' | 'running';
  priority: 'normal' | 'urgent';
  approved?: boolean;
}

export interface ActiveNodeView {
  id: string;
  reachable: boolean;
  /** Noxio jobs running there (as the node reports, falling back to the hub's count). */
  running: number;
  capacity: number;
  gpuUtilAvg: number | null;
  userIdleSeconds: number | null;
  /** Network KB/s (received + sent) and CPU %, last-minute averages; null/absent when the node doesn't report them. */
  netKBps?: number | null;
  cpuUtilAvg?: number | null;
}

/**
 * What the machine is busy with besides Noxio jobs and the user's hands: the
 * GPU, network traffic (a download, copy or sync) or the CPU. Empty = quiet.
 * Shared by switching, direct power actions and idle shutdown.
 */
export function busyWith(cfg: SlotConfig, a: { gpuUtilAvg?: number | null; netKBps?: number | null; cpuUtilAvg?: number | null }, where: string): string[] {
  const out: string[] = [];
  if (a.gpuUtilAvg != null && a.gpuUtilAvg >= (cfg.gpuBusyPercent ?? 20)) out.push(`the GPU on ${where} is busy (${a.gpuUtilAvg}%) with something you started`);
  if (a.netKBps != null && a.netKBps >= (cfg.netBusyKBps ?? 500)) out.push(`${where} is moving data (${a.netKBps >= 1024 ? `${(a.netKBps / 1024).toFixed(1)} MB/s` : `${a.netKBps} KB/s`}: a download, copy or sync)`);
  if (a.cpuUtilAvg != null && a.cpuUtilAvg >= (cfg.cpuBusyPercent ?? 60)) out.push(`the CPU on ${where} is busy (${a.cpuUtilAvg}%)`);
  return out;
}

export interface SlotInput {
  now: number;
  jobs: SlotJob[];
  /** 'off' | 'booting' | 'unknown' | running system id. */
  power: string;
  /** A power action is in progress. */
  transitioning: boolean;
  active?: ActiveNodeView;
  batch: { system: string; startedAt: number } | null;
  cfg: SlotConfig;
  hasPower: boolean;
}

export type SlotAction =
  | { type: 'dispatch'; jobIds: string[]; batch: { system: string; startedAt: number } | null }
  | { type: 'power-on'; system: string; batchStart: number }
  | { type: 'switch'; system: string; batchStart: number }
  | { type: 'wait'; reasons: Record<string, string>; approvals: Record<string, string>; batch?: { system: string; startedAt: number } | null }
  | { type: 'idle' };

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

export function decideSlot(input: SlotInput): SlotAction {
  const { now, cfg, power } = input;
  const pending = input.jobs.filter((j) => j.status !== 'running').sort((a, b) => a.createdAt - b.createdAt);
  if (!pending.length) return { type: 'idle' };

  const reasons: Record<string, string> = {};
  const approvals: Record<string, string> = {};
  const waitAll = (why: string, batch?: SlotInput['batch']): SlotAction => {
    for (const j of pending) reasons[j.id] = why;
    return { type: 'wait', reasons, approvals, ...(batch !== undefined ? { batch } : {}) };
  };

  if (input.transitioning) return waitAll(power === 'off' ? 'starting the PC' : 'the PC is switching systems');
  if (power === 'booting') return waitAll('the PC is booting');
  if (power === 'unknown') return waitAll("can't tell what the PC is doing right now");

  if (power === 'off') {
    if (!input.hasPower) return waitAll('the PC is off (no power control configured)');
    if (cfg.autoPowerOn === false) return waitAll('the PC is off');
    return { type: 'power-on', system: pending[0].node, batchStart: now };
  }

  const current = power;
  const others = pending.filter((j) => j.node !== current);
  const mine = pending.filter((j) => j.node === current);

  // The batch on the running system: jobs queued before it began, or all of them while nobody else waits.
  let batch = input.batch && input.batch.system === current ? input.batch : null;
  if (!batch && mine.length) batch = { system: current, startedAt: now };
  const eligible = mine.filter((j) => !others.length || j.createdAt <= (batch?.startedAt ?? now));

  const active = input.active && input.active.id === current ? input.active : undefined;

  if (eligible.length) {
    if (!active || !active.reachable) {
      for (const j of eligible) reasons[j.id] = `${current} is running, but Noxio isn't answering on it`;
      for (const j of others) reasons[j.id] = `waiting for ${current} (Noxio isn't answering there)`;
      return { type: 'wait', reasons, approvals, batch };
    }
    const free = Math.max(0, active.capacity - active.running);
    if (free > 0) return { type: 'dispatch', jobIds: eligible.slice(0, free).map((j) => j.id), batch };
    for (const j of eligible) reasons[j.id] = `queued on ${current} behind ${plural(active.running, 'running job')}`;
    for (const j of others) reasons[j.id] = `waiting for ${current} to finish its jobs`;
    return { type: 'wait', reasons, approvals, batch };
  }

  // Nothing (more) to run on the current system: the oldest other system gets its turn.
  const next = others[0];
  const nextJobs = others.filter((j) => j.node === next.node);
  const approved = nextJobs.some((j) => j.approved);
  for (const j of mine) reasons[j.id] = `queued for ${current}'s next turn (other systems are waiting)`;

  if (!input.hasPower) return waitAll(`the PC is on ${current}; switching needs power control`);

  // Running Noxio jobs always finish first, approval or not.
  const running = active?.running ?? 0;
  if (running > 0) {
    for (const j of others) reasons[j.id] = `waiting for ${current} to finish ${plural(running, 'job')}`;
    return { type: 'wait', reasons, approvals, batch };
  }

  const blockers: string[] = active?.reachable ? busyWith(cfg, active, current) : [];
  const idleNeeded = cfg.userIdleSeconds ?? 600;
  const idle = active?.reachable ? active.userIdleSeconds : null;
  let unknown = false;
  if (idle === null) {
    if ((cfg.unknownActivity ?? 'ask') === 'ask') unknown = true;
  } else if (idle < idleNeeded) {
    blockers.push(`you're using the PC (${current}, active ${idle < 60 ? 'just now' : `${Math.round(idle / 60)} min ago`})`);
  }

  if (approved) return { type: 'switch', system: next.node, batchStart: now };

  if (!blockers.length && !unknown) return { type: 'switch', system: next.node, batchStart: now };

  const askText = unknown && !blockers.length
    ? `The PC is on ${current} and Noxio can't tell if you're using it. Switch to ${next.node}?`
    : `${blockers.join('; ')}. Switch to ${next.node} anyway?`;
  const urgent = nextJobs.filter((j) => j.priority === 'urgent');
  if (unknown && !blockers.length) {
    // Ask once, on the oldest job of the next system.
    approvals[next.id] = askText;
  } else if (urgent.length) {
    approvals[urgent[0].id] = askText;
  }
  for (const j of others) if (!approvals[j.id]) reasons[j.id] = blockers.length ? `waiting: ${blockers.join('; ')}` : `waiting for your OK to switch the PC to ${next.node}`;
  return { type: 'wait', reasons, approvals, batch };
}
