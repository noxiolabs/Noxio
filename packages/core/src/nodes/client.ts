/**
 * @file client.ts
 * @description The hub's client for one node. The hub always calls the node
 * (never the reverse). Tries the main URL (the cable), then fallbacks
 * (Tailscale), and remembers which one answered.
 */

import type { NodeConfig } from '../kernel/config';
import type { ModelInfo } from '../providers/types';
import { readNdjson } from '../providers/sse';
import type { JobEvent } from '../jobs/store';

export interface NodeStatus {
  nodeId: string;
  version: string;
  jobs: { running: number; queued: number };
  activity: {
    gpu: { util: number; utilAvg: number; memUsedMB: number; memTotalMB: number } | null;
    /** Older nodes don't send these. */
    net?: { rxKBps: number; txKBps: number } | null;
    cpu?: { util: number; utilAvg: number } | null;
    userIdleSeconds: number | null;
  };
  allowUncensored: boolean;
  /** The node is holding its machine awake (a job or download is running). */
  keepAwake?: boolean;
}

export class NodeUnreachable extends Error {}

export class NodeClient {
  private working?: string;
  lastStatus?: NodeStatus;
  lastSeen = 0;
  lastError?: string;

  constructor(public cfg: NodeConfig) {}

  get id(): string {
    return this.cfg.id;
  }

  private urls(): string[] {
    const all = [this.cfg.url, ...(this.cfg.fallbackUrls ?? [])].map((u) => u.replace(/\/$/, ''));
    return this.working ? [this.working, ...all.filter((u) => u !== this.working)] : all;
  }

  /** Sends one request, trying each URL. Timeouts apply to connecting/headers, not to a long stream. */
  async request(pathname: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<Response> {
    let lastErr: unknown;
    for (const base of this.urls()) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), init.timeoutMs ?? 5000);
      const outer = init.signal;
      const onOuter = () => ctrl.abort();
      outer?.addEventListener('abort', onOuter);
      try {
        const res = await fetch(base + pathname, {
          ...init,
          signal: ctrl.signal,
          headers: { 'content-type': 'application/json', authorization: `Bearer ${this.cfg.token}`, ...(init.headers ?? {}) },
        });
        clearTimeout(timer);
        this.working = base;
        this.lastSeen = Date.now();
        return res;
      } catch (err) {
        clearTimeout(timer);
        outer?.removeEventListener('abort', onOuter);
        if (outer?.aborted) throw err;
        lastErr = err;
      }
    }
    this.working = undefined;
    this.lastError = (lastErr as Error)?.message;
    throw new NodeUnreachable(`node '${this.id}' is not reachable`);
  }

  private async json<T>(pathname: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<T> {
    const res = await this.request(pathname, init);
    const body = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) {
      const err = new Error(body?.error?.message ?? `node '${this.id}' returned HTTP ${res.status}`) as Error & { status: number; code?: string };
      err.status = res.status;
      err.code = body?.error?.code;
      throw err;
    }
    return body as T;
  }

  /** Fresh status, or throws NodeUnreachable. */
  async status(): Promise<NodeStatus> {
    try {
      const s = await this.json<NodeStatus>('/noxio/status', { timeoutMs: 3000 });
      this.lastStatus = s;
      this.lastError = undefined;
      return s;
    } catch (err) {
      this.lastStatus = undefined;
      throw err;
    }
  }

  async models(): Promise<ModelInfo[]> {
    const body = await this.json<{ data: { id: string; uncensored?: boolean; size_bytes?: number }[] }>('/v1/models', { timeoutMs: 5000 });
    return body.data.map((m) => ({ id: `${m.id}@${this.id}`, provider: 'node', node: this.id, uncensored: m.uncensored, sizeBytes: m.size_bytes }));
  }

  /** Starts a job on the node; returns the node's job id. */
  async submit(body: Record<string, unknown>): Promise<string> {
    const job = await this.json<{ id: string }>('/noxio/jobs', { method: 'POST', body: JSON.stringify(body), timeoutMs: 15000 });
    return job.id;
  }

  async getJob(id: string): Promise<any> {
    return this.json(`/noxio/jobs/${encodeURIComponent(id)}`, { timeoutMs: 5000 });
  }

  /** What the node's tools act on (OS, shell, work folder) and their definitions. */
  async toolInfo(): Promise<{ info: Record<string, string>; tools: unknown[] }> {
    return this.json('/noxio/tools', { timeoutMs: 8000 });
  }

  /** Runs one tool on the node (the hub has already asked the user where needed). */
  async runTool(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    return this.json('/noxio/tools/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tool, args }), timeoutMs: 960_000, signal });
  }

  async cancel(id: string): Promise<void> {
    await this.json(`/noxio/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST', timeoutMs: 5000 });
  }

  /** Streams a node job's events after `after` until it finishes or the connection drops. */
  async *follow(id: string, after: number, signal?: AbortSignal): AsyncGenerator<JobEvent> {
    const res = await this.request(`/noxio/jobs/${encodeURIComponent(id)}/events?after=${after}&follow=1`, { signal, timeoutMs: 10000 });
    if (!res.ok) {
      const err = new Error(`node '${this.id}' events returned HTTP ${res.status}`) as Error & { status: number };
      err.status = res.status;
      throw err;
    }
    for await (const ev of readNdjson(res.body!)) yield ev as JobEvent;
  }
}
