/**
 * @file manager.ts
 * @description Runs jobs. Every piece of work (a prompt for a model, an
 * interactive chat with a PC model) is a job, so it is queued fairly, visible
 * in one list, and its output is kept.
 *
 * Lanes:
 * - local GPU lane: models on this machine (Ollama, OpenAI-compatible), `localConcurrency` at once
 * - Claude lane: one call at a time; waits (or falls back) while Claude is limited
 * - remote nodes: sent to the node, which runs them on its own GPU lane; the
 *   hub copies the output as it streams and resumes by job id after a drop
 * - slots (the PC): nodes sharing one machine; see slot-policy.ts
 *
 * Hard rules enforced here (not left to any model):
 * - uncensored models only on nodes that allow them (never main)
 * - nothing switches or powers off a slot while the user is on it, unless the
 *   user approved that specific job or action
 */

import type { NoxioConfig, NodeConfig, SlotConfig } from '../kernel/config';
import type { ProviderRegistry } from '../providers/registry';
import { ProviderError, looksUncensored, type ChatRequest, type ChatCompletion } from '../providers/types';
import { FINISHED, JobStore, type Job, type NewJob } from './store';
import { NodeClient, NodeUnreachable, type NodeStatus } from '../nodes/client';
import type { PowerController } from '../nodes/power';
import { busyWith, decideSlot, type ActiveNodeView, type SlotJob } from './slot-policy';
import { hintPrompt, runTask, taskReport, type TaskSpec } from '../tasks/runner';
import path from 'path';

/** Network (KB/s, in + out) and CPU load from a node's status, for busyWith. */
function activityLoad(st: NodeStatus | undefined | null): { netKBps: number | null; cpuUtilAvg: number | null } {
  const n = st?.activity.net;
  return { netKBps: n ? n.rxKBps + n.txKBps : null, cpuUtilAvg: st?.activity.cpu?.utilAvg ?? null };
}

export interface SubmitInput {
  model: string;
  messages?: ChatRequest['messages'];
  prompt?: string;
  system?: string;
  request?: Partial<ChatRequest>;
  title?: string;
  priority?: 'normal' | 'urgent';
  background?: boolean;
  fallbackModel?: string;
  origin?: string;
  /** A try-and-fail task instead of a single prompt (see tasks/runner.ts). */
  task?: TaskSpec;
}

interface SlotState {
  cfg: SlotConfig;
  power: string;
  powerCheckedAt: number;
  transitioning: boolean;
  batch: { system: string; startedAt: number } | null;
  /** After a failed power action, don't retry before this. */
  backoffUntil: number;
  lastError?: string;
  /** Failed power actions in a row (reset when one works or jobs get dispatched). */
  failures?: number;
  /** When the slot's machine was first seen idle enough to shut down (idleOff). */
  idleSince?: number;
}

const LOCAL = 'local';

/**
 * Failed starts/switches in a row before the jobs waiting on them fail with the error.
 * Interactive requests (OpenCode, the chat page) have someone waiting, so they fail
 * after the first; background jobs get a few tries (2 min apart).
 */
export const POWER_TRIES = { interactive: 1, background: 3 };

export class JobManager {
  readonly nodes = new Map<string, NodeClient>();
  private slots = new Map<string, SlotState>();
  private power = new Map<string, PowerController>();
  private aborts = new Map<string, AbortController>();
  private followers = new Set<string>();
  /** Task jobs waiting for Claude's hint: nothing may finish, follow or escalate them meanwhile. */
  private escalating = new Set<string>();
  /** Hint calls go to Claude one at a time, like the Claude lane. */
  private hintQueue: Promise<unknown> = Promise.resolve();
  private timer?: NodeJS.Timeout;
  private ticking = false;
  private again = false;
  private nodePollAt = new Map<string, number>();
  private stopped = false;

  constructor(
    private config: NoxioConfig,
    readonly store: JobStore,
    private registry: ProviderRegistry,
    private opts: { localConcurrency?: number; log?: (m: string) => void; pollMs?: number; workDir?: string; keepAwake?: { acquire(k: string): void; release(k: string): void } } = {},
  ) {
    for (const n of config.nodes) this.nodes.set(n.id, new NodeClient(n));
    for (const s of config.slots) {
      this.slots.set(s.id, { cfg: s, power: 'unknown', powerCheckedAt: 0, transitioning: false, batch: null, backoffUntil: 0 });
    }
    store.on('changed', () => this.kick());
  }

  private log(m: string): void {
    this.opts.log?.(m);
  }

  addPowerController(pc: PowerController): void {
    this.power.set(pc.id, pc);
  }

  // ─── Submitting ────────────────────────────────────────────────────────────

  /** Validates and queues a job. Throws (with an HTTP status) when it can't ever run. */
  async submit(input: SubmitInput): Promise<Job> {
    if (input.task) {
      const t = input.task;
      if (typeof t.instructions !== 'string' || !t.instructions.trim()) throw new ProviderError('task.instructions is required', 400, 'invalid_request');
      if (typeof t.check !== 'string' || !t.check.trim()) throw new ProviderError('task.check is required (a command that exits 0 when the task is done)', 400, 'invalid_request');
      if (t.files && (typeof t.files !== 'object' || Object.values(t.files).some((v) => typeof v !== 'string'))) throw new ProviderError('task.files must map paths to text', 400, 'invalid_request');
      if (!input.messages && !input.prompt) input = { ...input, prompt: t.instructions };
    }
    const messages = input.messages ?? [
      ...(input.system ? [{ role: 'system' as const, content: input.system }] : []),
      { role: 'user' as const, content: input.prompt ?? '' },
    ];
    if (!messages.length || (!input.messages && !input.prompt)) throw new ProviderError('prompt or messages is required', 400, 'invalid_request');

    const resolved = await this.registry.resolve(input.model, [...this.nodes.keys()]);
    if (resolved.kind === 'agent') throw new ProviderError("the 'noxio' agent is chat-only; send jobs to a model", 400, 'invalid_request');

    const node = resolved.kind === 'node' ? resolved.node : LOCAL;
    const target = resolved.model;
    this.assertAllowed(node, target);
    if (input.task && node === LOCAL && !this.config.tasks?.enabled) {
      throw new ProviderError(`task jobs are off on '${this.config.nodeId}' (they run model-written code); set tasks.enabled in its config`, 403, 'not_allowed');
    }
    if (input.task && node === LOCAL && this.registry.get('claude')?.handles?.(target)) {
      throw new ProviderError('task jobs run on local models; Claude is used for hints (task.escalate)', 400, 'invalid_request');
    }
    if (input.fallbackModel) {
      const fb = await this.registry.resolve(input.fallbackModel, [...this.nodes.keys()]);
      if (fb.kind === 'node') this.assertAllowed(fb.node, fb.model);
      else if (fb.kind === 'local') this.assertAllowed(LOCAL, fb.model);
    }

    const job = this.store.create({
      model: input.model,
      node,
      target,
      request: { ...(input.request ?? {}), model: target, messages },
      title: input.title,
      priority: input.priority,
      background: input.background,
      fallbackModel: input.fallbackModel,
      origin: input.origin,
      task: input.task,
    } satisfies NewJob);
    this.kick();
    return job;
  }

  isUncensored(model: string): boolean {
    const bare = model.replace(/:latest$/, '');
    return this.config.models[model]?.uncensored ?? this.config.models[bare]?.uncensored ?? looksUncensored(model);
  }

  /** Hard rule: uncensored models only where the node allows them. */
  assertAllowed(node: string, model: string): void {
    if (!this.isUncensored(model)) return;
    const allowed = node === LOCAL ? this.config.allowUncensored : !!this.nodes.get(node)?.cfg.allowUncensored;
    if (!allowed) {
      throw new ProviderError(`'${model}' is an uncensored model and ${node === LOCAL ? 'this machine' : `'${node}'`} doesn't run uncensored models`, 403, 'not_allowed');
    }
  }

  cancel(id: string): Job {
    const job = this.store.get(id);
    if (!job) throw Object.assign(new Error(`no job '${id}'`), { status: 404, code: 'not_found' });
    if (FINISHED.includes(job.status)) return job;
    this.aborts.get(id)?.abort();
    if (job.remote) {
      const client = this.nodes.get(job.remote.node);
      client?.cancel(job.remote.jobId).catch(() => {});
    }
    this.store.append(id, 'error', { message: 'cancelled' });
    return this.store.update(id, { status: 'cancelled', reason: undefined, error: 'cancelled' });
  }

  /** The user's OK for a job that asked (e.g. switching the PC while it may be in use). */
  approve(id: string): Job {
    const job = this.store.get(id);
    if (!job) throw Object.assign(new Error(`no job '${id}'`), { status: 404, code: 'not_found' });
    const patch: Partial<Job> = { approved: true };
    if (job.status === 'needs-approval') { patch.status = 'queued'; patch.reason = 'approved'; }
    return this.store.update(id, patch);
  }

  // ─── Loop ──────────────────────────────────────────────────────────────────

  start(): void {
    this.recover();
    this.timer = setInterval(() => this.kick(), this.opts.pollMs ?? 2000);
    this.timer.unref?.();
    this.kick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    for (const a of this.aborts.values()) a.abort();
    this.store.flush();
  }

  /** After a restart: resume following remote jobs; local jobs that were running are queued again once. */
  private recover(): void {
    for (const job of this.store.list({ status: ['running'] })) {
      if (job.node !== LOCAL && job.remote) continue; // resumed by tick()
      if (job.attempts < 2) this.store.update(job.id, { status: 'queued', reason: 'interrupted by a restart; queued again' });
      else this.store.update(job.id, { status: 'failed', error: 'interrupted by a restart', reason: undefined });
    }
  }

  kick(): void {
    if (this.stopped) return;
    if (this.ticking) { this.again = true; return; }
    this.ticking = true;
    this.tick()
      .catch((err) => this.log(`scheduler error: ${(err as Error).stack ?? err}`))
      .finally(() => {
        this.ticking = false;
        if (this.again) { this.again = false; setImmediate(() => this.kick()); }
      });
  }

  private async tick(): Promise<void> {
    const now = Date.now();
    const open = this.store.list({ status: ['queued', 'waiting', 'needs-approval', 'running'] });

    // Remote jobs that are running but nobody is following (after a restart or a drop).
    for (const j of open) if (j.status === 'running' && j.remote && !this.followers.has(j.id) && !this.escalating.has(j.id)) void this.followRemote(j);

    // Jobs whose wait-until has passed become queued again.
    for (const j of open) {
      if (j.status === 'waiting' && j.notBefore && j.notBefore <= now) this.store.update(j.id, { status: 'queued', notBefore: undefined });
    }

    const ready = (j: Job) => (j.status === 'queued' || j.status === 'waiting') && (!j.notBefore || j.notBefore <= now);

    // Local lanes.
    const local = open.filter((j) => j.node === LOCAL);
    const isClaude = (j: Job) => this.registry.get('claude')?.handles?.(j.target) ?? false;
    this.runLane(local.filter(isClaude), 1, ready);
    this.runLane(local.filter((j) => !isClaude(j)), this.opts.localConcurrency ?? 1, ready);

    // Remote nodes outside a slot.
    for (const client of this.nodes.values()) {
      if (client.cfg.slot) continue;
      const jobs = open.filter((j) => j.node === client.id);
      if (!jobs.length) continue;
      const status = await this.nodeStatus(client, now);
      if (!status) {
        for (const j of jobs.filter(ready)) this.setReason(j, `waiting: ${client.id} isn't reachable`);
        continue;
      }
      const running = jobs.filter((j) => j.status === 'running').length;
      const free = (client.cfg.maxConcurrent ?? 1) - running;
      for (const j of jobs.filter(ready).sort((a, b) => a.createdAt - b.createdAt).slice(0, Math.max(0, free))) void this.dispatchRemote(j, client);
    }

    // Slots.
    for (const slot of this.slots.values()) await this.tickSlot(slot, open, now);
  }

  private setReason(j: Job, reason: string, status: Job['status'] = 'waiting'): void {
    if (j.reason !== reason || j.status !== status) this.store.update(j.id, { status, reason });
  }

  private runLane(jobs: Job[], concurrency: number, ready: (j: Job) => boolean): void {
    const running = jobs.filter((j) => j.status === 'running').length;
    const queue = jobs.filter(ready).sort((a, b) => (a.priority === b.priority ? a.createdAt - b.createdAt : a.priority === 'urgent' ? -1 : 1));
    queue.slice(0, Math.max(0, concurrency - running)).forEach((j) => void this.runLocal(j));
    queue.slice(Math.max(0, concurrency - running)).forEach((j, i) => {
      const why = running + i > 0 ? `queued behind ${running + i} job${running + i === 1 ? '' : 's'} on this machine` : 'queued';
      if (j.status === 'queued' && j.reason !== why) this.store.update(j.id, { reason: why });
    });
  }

  // ─── Local execution ───────────────────────────────────────────────────────

  private async runLocal(job: Job): Promise<void> {
    const ctrl = new AbortController();
    this.aborts.set(job.id, ctrl);
    this.store.update(job.id, { status: 'running', reason: undefined, attempts: job.attempts + 1 });
    this.opts.keepAwake?.acquire(job.id);
    try {
      const resolved = await this.registry.resolve(job.target);
      if (resolved.kind !== 'local') throw new ProviderError(`'${job.target}' is not a local model`, 400);
      if (job.task) {
        const result = await runTask(job.task, {
          provider: resolved.provider,
          model: resolved.model,
          workDir: path.join(this.opts.workDir ?? 'work', job.id),
          signal: ctrl.signal,
          request: {
            ...(job.request.think !== undefined ? { think: job.request.think } : {}),
            ...(job.request.temperature !== undefined ? { temperature: job.request.temperature } : {}),
          },
          progress: (text) => this.store.delta(job.id, { content: text }),
        });
        const report = taskReport(result, job.task);
        this.finish(job.id, {
          id: `task-${job.id}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: resolved.model,
          choices: [{ index: 0, message: { role: 'assistant', content: report }, finish_reason: 'stop' }],
          noxio: { provider: resolved.provider.id, node: this.config.nodeId, task: result },
        });
        return;
      }
      const completion = await resolved.provider.chat({ ...job.request, model: resolved.model }, {
        signal: ctrl.signal,
        background: job.background,
        onChunk: (c) => {
          const d = c.choices?.[0]?.delta;
          if (d && (d.content || d.reasoning || d.tool_calls)) this.store.delta(job.id, d);
        },
      });
      this.finish(job.id, completion);
    } catch (err) {
      if (this.store.get(job.id)?.status === 'cancelled') return;
      const e = err as ProviderError;
      if (e.status === 429 && /^claude_/.test(e.code)) {
        if (job.fallbackModel) {
          await this.reroute(job, `answered by ${job.fallbackModel} instead: ${e.message}`);
        } else {
          const until = Date.now() + (e.retryAfterMs ?? 3600_000);
          this.store.update(job.id, { status: 'waiting', reason: `${e.message}; will run after ${new Date(until).toLocaleTimeString()}`, notBefore: until });
        }
        return;
      }
      this.fail(job.id, e.message ?? String(err));
    } finally {
      this.opts.keepAwake?.release(job.id);
      this.aborts.delete(job.id);
      this.kick();
    }
  }

  /** Moves a Claude job to its fallback model and labels it. */
  private async reroute(job: Job, note: string): Promise<void> {
    const fb = await this.registry.resolve(job.fallbackModel!, [...this.nodes.keys()]);
    const node = fb.kind === 'node' ? fb.node : LOCAL;
    const target = fb.kind === 'agent' ? job.fallbackModel! : fb.model;
    this.store.append(job.id, 'note', { message: note });
    this.store.update(job.id, {
      node, target, request: { ...job.request, model: target }, fallbackModel: undefined,
      status: 'queued', reason: 'Claude unavailable; using the fallback model', note,
    });
  }

  private finish(id: string, completion: ChatCompletion): void {
    if (this.escalating.has(id)) return; // a late copy of the round that is being escalated
    const job = this.store.get(id)!;
    const taskResult = completion?.noxio?.task;
    if (job.task && taskResult) {
      this.store.update(id, { taskResult });
      if (this.canEscalate(job, taskResult)) { void this.escalate(id); return; }
    }
    const text = completion.choices?.[0]?.message?.content;
    this.store.append(id, 'done', { completion });
    this.store.update(id, {
      status: 'done', reason: undefined, completion,
      // Task jobs: the report replaces the progress log. Chats: keep the longer of streamed and final text.
      text: typeof text === 'string' && (job.task || text.length >= (job.text?.length ?? 0)) ? text : job.text,
    });
    setTimeout(() => this.store.release(id), 60_000).unref?.();
  }

  /** A stuck task gets a hint from Claude (if it has escalations left and Claude has room). */
  private canEscalate(job: Job, r: NonNullable<Job['taskResult']>): boolean {
    if (r.passed || !job.task) return false;
    if (this.escalating.has(job.id)) return false;
    if ((job.task.hints?.length ?? 0) >= (job.task.escalate ?? 1)) return false;
    // Only the machine that has Claude escalates (the hub); a node just reports "not passed".
    const claude = this.registry.get('claude');
    return !!claude && this.config.claude.enabled && claude.status?.().state === 'available';
  }

  private async escalate(id: string): Promise<void> {
    if (this.escalating.has(id)) return;
    this.escalating.add(id);
    const job = this.store.get(id)!;
    const spec = job.task!;
    const r = job.taskResult!;
    // Drop the finished node round now, so nothing follows it again while Claude thinks.
    this.store.update(id, { reason: 'stuck; asking Claude for a hint', remote: undefined });
    this.store.append(id, 'note', { message: `not passed after ${r.attempts} check runs; asking Claude for a hint` });
    let hint = '';
    try {
      const ask = async () => {
        const resolved = await this.registry.resolve('claude');
        if (resolved.kind !== 'local') throw new Error('claude is not available here');
        const c = await resolved.provider.chat({ model: resolved.model, messages: [{ role: 'user', content: hintPrompt(spec, r) }] }, { background: true });
        const t = c.choices?.[0]?.message?.content;
        return typeof t === 'string' ? t.trim() : '';
      };
      const p = this.hintQueue.then(ask, ask);
      this.hintQueue = p.catch(() => {});
      hint = await p;
    } catch (err) {
      this.store.append(id, 'note', { message: `no hint: ${(err as Error).message}` });
    } finally {
      this.escalating.delete(id);
    }
    const cur = this.store.get(id)!;
    if (FINISHED.includes(cur.status)) return;
    if (!hint) {
      // Finish with what the model got (escalate is used up so finish() won't loop).
      this.store.update(id, { task: { ...spec, escalate: spec.hints?.length ?? 0 } });
      this.finish(id, this.taskCompletion(cur));
      return;
    }
    this.store.delta(id, { content: `\nhint from Claude: ${hint}\n` });
    this.store.update(id, {
      task: { ...spec, files: r.files, hints: [...(spec.hints ?? []), hint] },
      status: 'queued', reason: 'trying again with a hint from Claude', attempts: 0, remote: undefined,
    });
  }

  private taskCompletion(job: Job): ChatCompletion {
    return {
      id: `task-${job.id}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: job.target,
      choices: [{ index: 0, message: { role: 'assistant', content: taskReport(job.taskResult!, job.task!) }, finish_reason: 'stop' }],
      noxio: { provider: 'task', task: job.taskResult },
    };
  }

  private fail(id: string, message: string): void {
    this.store.append(id, 'error', { message });
    this.store.update(id, { status: 'failed', reason: undefined, error: message });
    setTimeout(() => this.store.release(id), 60_000).unref?.();
  }

  // ─── Remote execution ──────────────────────────────────────────────────────

  private async nodeStatus(client: NodeClient, now: number, maxAgeMs = 8000): Promise<NodeStatus | undefined> {
    const at = this.nodePollAt.get(client.id) ?? 0;
    if (now - at < maxAgeMs) return client.lastStatus;
    this.nodePollAt.set(client.id, now);
    try { return await client.status(); } catch { return undefined; }
  }

  private async dispatchRemote(job: Job, client: NodeClient): Promise<void> {
    this.store.update(job.id, { status: 'running', reason: `sent to ${client.id}`, attempts: job.attempts + 1 });
    try {
      const remoteId = await client.submit({
        model: job.target,
        messages: job.request.messages,
        request: job.request,
        title: job.title,
        background: job.background,
        priority: job.priority,
        task: job.task ? { ...job.task, escalate: 0 } : undefined,
        origin: `hub:${this.config.nodeId}:${job.id}`,
      });
      this.store.update(job.id, { remote: { node: client.id, jobId: remoteId, seq: 0 } });
      await this.followRemote(this.store.get(job.id)!);
    } catch (err) {
      const e = err as Error & { status?: number };
      if (err instanceof NodeUnreachable) {
        this.store.update(job.id, { status: 'queued', reason: `${client.id} isn't reachable; will retry`, remote: undefined });
      } else {
        this.fail(job.id, `${client.id}: ${e.message}`);
      }
    }
  }

  /** Copies a node job's events into the hub job until it finishes; resumes by seq after drops. */
  private async followRemote(job: Job): Promise<void> {
    if (this.followers.has(job.id) || this.escalating.has(job.id) || !job.remote) return;
    const client = this.nodes.get(job.remote.node);
    if (!client) { this.fail(job.id, `node '${job.remote.node}' is no longer configured`); return; }
    this.followers.add(job.id);
    const ctrl = new AbortController();
    this.aborts.set(job.id, ctrl);
    let backoff = 1000;
    let lostSince = 0;
    try {
      while (!ctrl.signal.aborted) {
        const cur = this.store.get(job.id)!;
        if (FINISHED.includes(cur.status)) return;
        try {
          for await (const ev of client.follow(cur.remote!.jobId, cur.remote!.seq, ctrl.signal)) {
            lostSince = 0;
            backoff = 1000;
            const j = this.store.get(job.id)!;
            this.store.update(job.id, { remote: { ...j.remote!, seq: ev.seq } });
            if (ev.type === 'delta') this.store.delta(job.id, ev.data);
            else if (ev.type === 'note') this.store.append(job.id, 'note', ev.data);
            else if (ev.type === 'status' && ev.data?.status !== 'running' && !FINISHED.includes(ev.data?.status)) {
              this.store.update(job.id, { reason: `on ${client.id}: ${ev.data.reason ?? ev.data.status}` });
            } else if (ev.type === 'status' && ev.data?.status === 'running') {
              this.store.update(job.id, { reason: `running on ${client.id}` });
            } else if (ev.type === 'done') {
              this.finish(job.id, ev.data.completion);
              return;
            } else if (ev.type === 'error') {
              if (ev.data?.message === 'cancelled' && this.store.get(job.id)!.status === 'cancelled') return;
              this.fail(job.id, `${client.id}: ${ev.data?.message ?? 'failed'}`);
              return;
            }
          }
          // Stream ended without done/error: check the job directly.
          const remote = await client.getJob(this.store.get(job.id)!.remote!.jobId);
          if (remote.status === 'done') { this.finish(job.id, remote.completion); return; }
          if (remote.status === 'failed' || remote.status === 'cancelled') {
            this.retryOrFail(job.id, `${client.id}: ${remote.error ?? remote.status}`);
            return;
          }
        } catch (err) {
          if (ctrl.signal.aborted || FINISHED.includes(this.store.get(job.id)!.status)) return;
          const e = err as Error & { status?: number };
          if (e.status === 404) { this.retryOrFail(job.id, `${client.id} lost the job (it restarted?)`); return; }
          if (!lostSince) lostSince = Date.now();
          this.store.update(job.id, { reason: `connection to ${client.id} dropped; reconnecting` });
          // The PC moved on to another system: the job is gone with it.
          const slot = client.cfg.slot ? this.slots.get(client.cfg.slot) : undefined;
          if (slot && slot.power !== client.id && slot.power !== 'unknown' && Date.now() - lostSince > 60_000) {
            this.retryOrFail(job.id, `${client.id} went away (PC is now ${slot.power})`);
            return;
          }
          if (Date.now() - lostSince > 30 * 60_000) { this.retryOrFail(job.id, `${client.id} unreachable for 30 minutes`); return; }
        }
        await new Promise((r) => setTimeout(r, backoff));
        backoff = Math.min(backoff * 2, 30_000);
      }
    } finally {
      this.followers.delete(job.id);
      this.aborts.delete(job.id);
      this.kick();
    }
  }

  private retryOrFail(id: string, message: string): void {
    const job = this.store.get(id)!;
    if (job.attempts < 2) {
      this.store.append(id, 'note', { message: `${message}; queued again` });
      this.store.update(id, { status: 'queued', reason: `${message}; queued again`, remote: undefined });
    } else {
      this.fail(id, message);
    }
  }

  // ─── Slots (the PC) ────────────────────────────────────────────────────────

  private powerOf(slot: SlotState): PowerController | undefined {
    return slot.cfg.power ? this.power.get(slot.cfg.power) : undefined;
  }

  /** False when the node's machine is known to be off or running another system (no point calling it). */
  async nodeMaybeUp(id: string): Promise<boolean> {
    const slotId = this.nodes.get(id)?.cfg.slot;
    const slot = slotId ? this.slots.get(slotId) : undefined;
    if (!slot) return true;
    await this.refreshSlot(slot); // cached for 15s
    if (slot.transitioning) return true;
    return slot.power === 'unknown' || slot.power === id;
  }

  slotNodes(slotId: string): NodeClient[] {
    return [...this.nodes.values()].filter((n) => n.cfg.slot === slotId);
  }

  /** Refreshes the slot's power state (from its controller, or by which node answers). */
  async refreshSlot(slot: SlotState, now = Date.now(), maxAgeMs = 15_000): Promise<void> {
    if (slot.transitioning || now - slot.powerCheckedAt < maxAgeMs) return;
    slot.powerCheckedAt = now;
    const pc = this.powerOf(slot);
    if (pc) {
      try { slot.power = await pc.status(); } catch { slot.power = 'unknown'; }
      return;
    }
    const answers = await Promise.all(this.slotNodes(slot.cfg.id).map(async (n) => ((await this.nodeStatus(n, now, 0)) ? n.id : null)));
    slot.power = answers.find(Boolean) ?? 'off';
  }

  private async tickSlot(slot: SlotState, open: Job[], now: number): Promise<void> {
    const ids = new Set(this.slotNodes(slot.cfg.id).map((n) => n.id));
    const jobs = open.filter((j) => ids.has(j.node));
    if (!jobs.length && slot.batch) slot.batch = null;
    if (!jobs.length) slot.failures = 0;
    if (!jobs.length) return this.idleOffCheck(slot, now);
    slot.idleSince = undefined;

    await this.refreshSlot(slot, now);
    const client = this.nodes.get(slot.power);
    let active: ActiveNodeView | undefined;
    if (client) {
      const st = await this.nodeStatus(client, now);
      const hubRunning = jobs.filter((j) => j.node === client.id && j.status === 'running').length;
      active = {
        id: client.id,
        reachable: !!st,
        running: Math.max(hubRunning, st?.jobs.running ?? 0),
        capacity: client.cfg.maxConcurrent ?? 1,
        gpuUtilAvg: st?.activity.gpu?.utilAvg ?? null,
        userIdleSeconds: st ? st.activity.userIdleSeconds : null,
        ...activityLoad(st),
      };
    }

    const ready = (j: Job) => j.status === 'running' || ((j.status === 'queued' || j.status === 'waiting' || j.status === 'needs-approval') && (!j.notBefore || j.notBefore <= now));
    const slotJobs: SlotJob[] = jobs.filter(ready).map((j) => ({
      id: j.id, node: j.node, createdAt: j.createdAt, status: j.status as SlotJob['status'], priority: j.priority, approved: j.approved,
    }));
    const pc = this.powerOf(slot);
    const action = decideSlot({
      now, jobs: slotJobs, power: slot.power, transitioning: slot.transitioning, active, batch: slot.batch, cfg: slot.cfg, hasPower: !!pc,
    });

    if (action.type === 'idle') return;
    if (action.type === 'dispatch') {
      slot.batch = action.batch;
      slot.lastError = undefined;
      slot.failures = 0;
      for (const id of action.jobIds) void this.dispatchRemote(this.store.get(id)!, client!);
      return;
    }
    if (action.type === 'wait') {
      if (action.batch !== undefined) slot.batch = action.batch;
      for (const [id, why] of Object.entries(action.reasons)) {
        const j = this.store.get(id)!;
        if (j.status !== 'running') this.setReason(j, why, j.status === 'needs-approval' && !j.approved ? 'needs-approval' : 'waiting');
      }
      for (const [id, question] of Object.entries(action.approvals)) {
        const j = this.store.get(id)!;
        if (!j.approved) this.setReason(j, question, 'needs-approval');
      }
      if (slot.lastError && now < slot.backoffUntil) {
        for (const j of jobs.filter((x) => x.status !== 'running')) this.setReason(j, `${slot.lastError}; retrying at ${new Date(slot.backoffUntil).toLocaleTimeString()}`);
      }
      return;
    }
    // power-on / switch
    if (!pc) return;
    if (now < slot.backoffUntil) {
      for (const j of jobs.filter((x) => x.status !== 'running')) this.setReason(j, `${slot.lastError ?? 'power action failed'}; retrying at ${new Date(slot.backoffUntil).toLocaleTimeString()}`);
      return;
    }
    const verb = action.type === 'power-on' ? 'starting the PC in' : 'switching the PC to';
    for (const j of jobs.filter((x) => x.status !== 'running')) this.setReason(j, `${verb} ${action.system}`);
    slot.transitioning = true;
    const from = slot.power;
    this.log(`slot ${slot.cfg.id}: ${verb} ${action.system} (was ${from})`);
    (action.type === 'power-on' ? pc.powerOn(action.system) : pc.switchTo(action.system))
      .then(() => {
        slot.batch = { system: action.system, startedAt: action.batchStart };
        slot.power = action.system;
        slot.lastError = undefined;
        slot.failures = 0;
        this.nodePollAt.delete(action.system);
      })
      .catch((err) => {
        slot.lastError = `couldn't ${action.type === 'power-on' ? 'start' : 'switch'} the PC: ${(err as Error).message}`;
        slot.backoffUntil = Date.now() + 120_000;
        slot.failures = (slot.failures ?? 0) + 1;
        this.log(`slot ${slot.cfg.id}: ${slot.lastError}`);
        // Don't leave people waiting on a switch that keeps failing (it may need a hand at the PC).
        for (const j of jobs) {
          const cur = this.store.get(j.id);
          if (!cur || cur.node !== action.system || !['queued', 'waiting', 'needs-approval'].includes(cur.status)) continue;
          if (slot.failures >= (cur.background ? POWER_TRIES.background : POWER_TRIES.interactive)) {
            this.fail(cur.id, `${slot.lastError} (tried ${slot.failures}×)`);
          }
        }
      })
      .finally(() => {
        slot.transitioning = false;
        slot.powerCheckedAt = 0;
        this.kick();
      });
  }

  /**
   * idleOff: shuts the slot's machine down once it has been idle for the set
   * time on one of the listed systems. Anything unclear (node unreachable, user
   * activity unknown) counts as not idle.
   */
  private async idleOffCheck(slot: SlotState, now: number): Promise<void> {
    const rule = slot.cfg.idleOff;
    const pc = this.powerOf(slot);
    if (!rule || !pc?.powerOff || slot.transitioning) { slot.idleSince = undefined; return; }
    await this.refreshSlot(slot, now, 60_000);
    const client = this.nodes.get(slot.power);
    if (!rule.systems.includes(slot.power) || !client) { slot.idleSince = undefined; return; }
    const st = await this.nodeStatus(client, now, 30_000);
    const idle = st?.activity.userIdleSeconds;
    const busy = !st || st.jobs.running > 0 || st.jobs.queued > 0 || st.keepAwake === true
      || idle === null || idle === undefined || idle < (slot.cfg.userIdleSeconds ?? 600)
      || busyWith(slot.cfg, { gpuUtilAvg: st.activity.gpu?.utilAvg ?? null, ...activityLoad(st) }, slot.power).length > 0;
    if (busy) { slot.idleSince = undefined; return; }
    slot.idleSince ??= now;
    if (now - slot.idleSince < rule.minutes * 60_000) return;
    slot.idleSince = undefined;
    this.log(`slot ${slot.cfg.id}: ${slot.power} idle for ${rule.minutes} min, shutting it down`);
    void this.runPower(slot, () => pc.powerOff!(), 'off');
  }

  /**
   * A power action asked for directly (CLI, API, the orchestrator's pc_power tool).
   * Refuses to switch or power off while the user is (or may be) on the machine
   * or Noxio jobs run there, unless `approvedByUser` (only the user's own CLI/API call sets it).
   */
  async powerAction(slotId: string, action: 'on' | 'off' | 'switch' | 'status', system?: string, approvedByUser = false): Promise<{ ok: boolean; state: string; message: string; needsApproval?: boolean }> {
    const slot = this.slots.get(slotId);
    if (!slot) return { ok: false, state: 'unknown', message: `no slot '${slotId}'` };
    slot.powerCheckedAt = 0;
    await this.refreshSlot(slot);
    const pc = this.powerOf(slot);
    if (action === 'status') return { ok: true, state: slot.power, message: `PC: ${slot.power}` };
    if (!pc) return { ok: false, state: slot.power, message: 'no power control configured for this machine' };
    if (slot.transitioning) return { ok: false, state: slot.power, message: 'a power action is already in progress' };
    if (system && !pc.systems.includes(system)) return { ok: false, state: slot.power, message: `unknown system '${system}' (${pc.systems.join(', ')})` };

    if (action === 'switch' && !system) return { ok: false, state: slot.power, message: `say which system to switch to (${pc.systems.join(', ')})` };
    // Switching a machine that is off starts it in that system; switching to the system it's on does nothing.
    if ((action === 'on' || action === 'switch') && slot.power === 'off') {
      void this.runPower(slot, () => pc.powerOn(system ?? pc.systems[0]), system ?? pc.systems[0]);
      return { ok: true, state: 'off', message: `starting the PC in ${system ?? pc.systems[0]}` };
    }
    if ((action === 'on' || action === 'switch') && (!system || system === slot.power)) return { ok: true, state: slot.power, message: `already on: ${slot.power}` };

    // Switching or powering off a running machine: check who's on it first.
    if (slot.power === 'off') return { ok: true, state: 'off', message: 'already off' };
    const client = this.nodes.get(slot.power);
    const st = client ? await this.nodeStatus(client, Date.now(), 0) : undefined;
    const hubRunning = this.store.list({ status: ['running'] }).filter((j) => j.node === slot.power).length;
    const running = Math.max(hubRunning, st?.jobs.running ?? 0);
    if (running > 0) return { ok: false, state: slot.power, message: `${slot.power} is running ${running} Noxio job(s); they finish first` };
    if (!approvedByUser) {
      const idle = st?.activity.userIdleSeconds ?? null;
      const need = slot.cfg.userIdleSeconds ?? 600;
      if (idle === null) return { ok: false, needsApproval: true, state: slot.power, message: `can't tell if you're using the PC (${slot.power}); ask the user first` };
      if (idle < need) return { ok: false, needsApproval: true, state: slot.power, message: `you're using the PC (${slot.power}, active ${Math.round(idle / 60)} min ago); ask the user first` };
      const busy = busyWith(slot.cfg, { gpuUtilAvg: st?.activity.gpu?.utilAvg ?? null, ...activityLoad(st) }, slot.power);
      if (busy.length) return { ok: false, needsApproval: true, state: slot.power, message: `${busy.join('; ')}; ask the user first` };
    }
    if (action === 'off') {
      if (!pc.powerOff) return { ok: false, state: slot.power, message: 'this power controller cannot power off' };
      void this.runPower(slot, () => pc.powerOff!(), 'off');
      return { ok: true, state: slot.power, message: `shutting down ${slot.power}` };
    }
    const to = system!;
    void this.runPower(slot, () => pc.switchTo(to), to);
    return { ok: true, state: slot.power, message: `switching the PC from ${slot.power} to ${to}` };
  }

  private async runPower(slot: SlotState, fn: () => Promise<void>, to: string): Promise<void> {
    slot.transitioning = true;
    try {
      await fn();
      slot.power = to;
      slot.batch = to === 'off' ? null : { system: to, startedAt: Date.now() };
    } catch (err) {
      slot.lastError = `power action failed: ${(err as Error).message}`;
      this.log(`slot ${slot.cfg.id}: ${slot.lastError}`);
    } finally {
      slot.transitioning = false;
      slot.powerCheckedAt = 0;
      this.kick();
    }
  }

  /** Everything the status endpoint and the orchestrator need. */
  async overview(): Promise<{
    slots: { id: string; power: string; transitioning: boolean; batch: SlotState['batch']; lastError?: string; systems: string[] }[];
    nodes: { id: string; slot?: string; reachable: boolean; status?: NodeStatus; allowUncensored: boolean; lastSeen: number }[];
    jobs: { running: number; queued: number; waiting: number; needsApproval: number };
  }> {
    const now = Date.now();
    await Promise.all([...this.slots.values()].map((s) => this.refreshSlot(s, now)));
    const nodes = await Promise.all([...this.nodes.values()].map(async (n) => {
      // Inside a slot, only the running system can answer; don't wait on the others.
      const slot = n.cfg.slot ? this.slots.get(n.cfg.slot) : undefined;
      const st = !slot || slot.power === n.id || slot.power === 'unknown' ? await this.nodeStatus(n, now) : undefined;
      return { id: n.id, slot: n.cfg.slot, reachable: !!st, status: st, allowUncensored: !!n.cfg.allowUncensored, lastSeen: n.lastSeen };
    }));
    const open = this.store.list({ status: ['queued', 'waiting', 'needs-approval', 'running'] });
    return {
      slots: [...this.slots.values()].map((s) => ({
        id: s.cfg.id, power: s.power, transitioning: s.transitioning, batch: s.batch, lastError: s.lastError,
        systems: this.slotNodes(s.cfg.id).map((n) => n.id),
      })),
      nodes,
      jobs: {
        running: open.filter((j) => j.status === 'running').length,
        queued: open.filter((j) => j.status === 'queued').length,
        waiting: open.filter((j) => j.status === 'waiting').length,
        needsApproval: open.filter((j) => j.status === 'needs-approval').length,
      },
    };
  }

  /** Local jobs (as a node reports them to its hub). */
  localCounts(): { running: number; queued: number } {
    const local = this.store.list({ status: ['queued', 'waiting', 'running', 'needs-approval'] }).filter((j) => j.node === LOCAL);
    return { running: local.filter((j) => j.status === 'running').length, queued: local.filter((j) => j.status !== 'running').length };
  }

  nodeConfig(id: string): NodeConfig | undefined {
    return this.nodes.get(id)?.cfg;
  }
}
