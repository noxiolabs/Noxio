/**
 * @file store.ts
 * @description Jobs and their event logs, kept on disk so they survive a
 * restart, a PC switch or a dropped connection. One `<id>.json` per job (its
 * current state) plus `<id>.ndjson` (every event, in order, numbered by `seq`).
 * Anyone can read events after a given seq and then follow live ones: that is
 * how the hub resumes a node's stream after the connection drops.
 */

import fs from 'fs';
import path from 'path';
import { EventEmitter } from 'events';
import type { ChatCompletion, ChatRequest, ChunkDelta } from '../providers/types';
import type { TaskResult, TaskSpec } from '../tasks/runner';

export type JobStatus = 'queued' | 'waiting' | 'needs-approval' | 'running' | 'done' | 'failed' | 'cancelled';
export const FINISHED: JobStatus[] = ['done', 'failed', 'cancelled'];

export interface Job {
  id: string;
  title?: string;
  /** Model as submitted, e.g. 'qwen3.5-35b@xwin', 'claude', 'orchestrator'. */
  model: string;
  /** Where it runs: 'local' (this machine) or a node id. */
  node: string;
  /** Model name on that node. */
  target: string;
  request: ChatRequest;
  status: JobStatus;
  /** Why it isn't running yet, in plain words ("waiting for xubuntu to finish 1 job"). */
  reason?: string;
  priority: 'normal' | 'urgent';
  /** Work nobody waits on interactively (counts against Claude's background reserve). */
  background: boolean;
  /** For Claude jobs: run this local model instead while Claude is limited (labelled in `note`). */
  fallbackModel?: string;
  approved?: boolean;
  /** Not before this time (ms), e.g. until Claude's limit resets. */
  notBefore?: number;
  attempts: number;
  origin?: string;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  finishedAt?: number;
  /** Present while a remote node runs it: the node's own job id and the last event seq copied. */
  remote?: { node: string; jobId: string; seq: number };
  text?: string;
  completion?: ChatCompletion;
  error?: string;
  /** Anything the reader should know about the answer, e.g. "answered by a local model: Claude was limited". */
  note?: string;
  /** Task jobs: the try-and-fail spec, and the last round's result. */
  task?: TaskSpec;
  taskResult?: TaskResult;
  seq: number;
}

export type JobEventType = 'status' | 'delta' | 'done' | 'error' | 'note';
export interface JobEvent { seq: number; t: number; type: JobEventType; data: any }

export interface NewJob {
  model: string;
  node: string;
  target: string;
  request: ChatRequest;
  title?: string;
  priority?: 'normal' | 'urgent';
  background?: boolean;
  fallbackModel?: string;
  origin?: string;
  task?: TaskSpec;
}

function newJobId(): string {
  const t = Date.now().toString(36);
  const r = Math.random().toString(36).slice(2, 6);
  return `j${t}${r}`;
}

export class JobStore extends EventEmitter {
  private jobs = new Map<string, Job>();
  private live = new Map<string, JobEvent[]>();
  private saveTimers = new Map<string, NodeJS.Timeout>();

  constructor(private dir: string, private keep = 1000) {
    super();
    this.setMaxListeners(0);
    fs.mkdirSync(dir, { recursive: true });
    this.load();
  }

  private load(): void {
    const files = fs.readdirSync(this.dir).filter((f) => f.endsWith('.json'));
    for (const f of files) {
      try {
        const job = JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8')) as Job;
        this.jobs.set(job.id, job);
      } catch { /* skip a damaged record */ }
    }
    const sorted = this.list();
    for (const old of sorted.slice(this.keep)) {
      if (!FINISHED.includes(old.status)) continue;
      this.jobs.delete(old.id);
      for (const ext of ['.json', '.ndjson']) fs.rmSync(path.join(this.dir, old.id + ext), { force: true });
    }
  }

  /** Newest first. */
  list(filter: { status?: JobStatus[]; node?: string; limit?: number } = {}): Job[] {
    let all = [...this.jobs.values()].sort((a, b) => b.createdAt - a.createdAt);
    if (filter.status) all = all.filter((j) => filter.status!.includes(j.status));
    if (filter.node) all = all.filter((j) => j.node === filter.node);
    return filter.limit ? all.slice(0, filter.limit) : all;
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  create(input: NewJob): Job {
    const now = Date.now();
    const job: Job = {
      id: newJobId(),
      title: input.title,
      model: input.model,
      node: input.node,
      target: input.target,
      request: input.request,
      status: 'queued',
      priority: input.priority ?? 'normal',
      background: input.background ?? true,
      fallbackModel: input.fallbackModel,
      attempts: 0,
      origin: input.origin,
      task: input.task,
      createdAt: now,
      updatedAt: now,
      seq: 0,
    };
    this.jobs.set(job.id, job);
    this.saveNow(job);
    this.append(job.id, 'status', { status: 'queued' });
    return job;
  }

  /** Changes fields; emits 'status' events when status or reason change. */
  update(id: string, patch: Partial<Job>): Job {
    const job = this.mustGet(id);
    // A finished job's status and reason are final (late writers can't reopen or relabel it).
    if (FINISHED.includes(job.status)) {
      const { status: _s, reason: _r, ...rest } = patch;
      patch = rest;
    }
    const statusChanged = patch.status !== undefined && patch.status !== job.status;
    const reasonChanged = patch.reason !== undefined && patch.reason !== job.reason;
    Object.assign(job, patch, { updatedAt: Date.now() });
    if (patch.status === 'running' && !job.startedAt) job.startedAt = job.updatedAt;
    if (patch.status && FINISHED.includes(patch.status)) job.finishedAt = job.updatedAt;
    if (statusChanged || reasonChanged) {
      this.append(id, 'status', { status: job.status, reason: job.reason });
      this.emit('changed', job);
    } else {
      this.saveSoon(job);
    }
    return job;
  }

  /** Adds an event to a job's log and tells live followers. */
  append(id: string, type: JobEventType, data: any): JobEvent {
    const job = this.mustGet(id);
    job.seq += 1;
    const ev: JobEvent = { seq: job.seq, t: Date.now(), type, data };
    fs.appendFileSync(path.join(this.dir, `${id}.ndjson`), JSON.stringify(ev) + '\n');
    if (!FINISHED.includes(job.status) || type === 'done' || type === 'error') {
      const buf = this.live.get(id) ?? [];
      buf.push(ev);
      this.live.set(id, buf);
    }
    if (type === 'done' || type === 'error' || type === 'status') this.saveNow(job);
    else this.saveSoon(job);
    this.emit(`event:${id}`, ev);
    this.emit('event', job, ev);
    return ev;
  }

  /** Streams text into a job: appends a delta event and grows `text`. */
  delta(id: string, d: ChunkDelta): void {
    const job = this.mustGet(id);
    if (d.content) job.text = (job.text ?? '') + d.content;
    this.append(id, 'delta', d);
  }

  /** Events with seq > after, from memory when live, else from disk. */
  events(id: string, after = 0): JobEvent[] {
    this.mustGet(id);
    const buf = this.live.get(id);
    if (buf && (buf[0]?.seq ?? Infinity) <= after + 1) return buf.filter((e) => e.seq > after);
    const file = path.join(this.dir, `${id}.ndjson`);
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l) as JobEvent; } catch { return null; } })
      .filter((e): e is JobEvent => !!e && e.seq > after);
  }

  /**
   * Calls `fn` for every event after `after`, then for live ones until the job
   * finishes (resolves) or `signal` aborts.
   */
  follow(id: string, after: number, fn: (ev: JobEvent) => void, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      let last = after;
      const deliver = (ev: JobEvent) => {
        if (ev.seq <= last) return;
        last = ev.seq;
        fn(ev);
      };
      const stop = () => {
        this.off(`event:${id}`, onEvent);
        signal?.removeEventListener('abort', stop);
        resolve();
      };
      const onEvent = (ev: JobEvent) => {
        deliver(ev);
        if (FINISHED.includes(this.mustGet(id).status) && (ev.type === 'done' || ev.type === 'error' || ev.type === 'status')) stop();
      };
      this.on(`event:${id}`, onEvent);
      signal?.addEventListener('abort', stop);
      for (const ev of this.events(id, after)) deliver(ev);
      if (FINISHED.includes(this.mustGet(id).status)) stop();
    });
  }

  /** Waits until the job finishes. */
  async wait(id: string, signal?: AbortSignal): Promise<Job> {
    await this.follow(id, this.mustGet(id).seq, () => {}, signal);
    return this.mustGet(id);
  }

  /** Frees the in-memory event buffer of finished jobs (they stay on disk). */
  release(id: string): void {
    const job = this.jobs.get(id);
    if (job && FINISHED.includes(job.status)) this.live.delete(id);
  }

  private mustGet(id: string): Job {
    const job = this.jobs.get(id);
    if (!job) throw Object.assign(new Error(`no job '${id}'`), { status: 404, code: 'not_found' });
    return job;
  }

  private saveNow(job: Job): void {
    const t = this.saveTimers.get(job.id);
    if (t) { clearTimeout(t); this.saveTimers.delete(job.id); }
    const file = path.join(this.dir, `${job.id}.json`);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(job));
    fs.renameSync(tmp, file);
  }

  private saveSoon(job: Job): void {
    if (this.saveTimers.has(job.id)) return;
    this.saveTimers.set(job.id, setTimeout(() => { this.saveTimers.delete(job.id); this.saveNow(job); }, 500));
  }

  /** Writes every pending record now (on shutdown). */
  flush(): void {
    for (const id of [...this.saveTimers.keys()]) {
      const job = this.jobs.get(id);
      if (job) this.saveNow(job);
    }
  }
}
