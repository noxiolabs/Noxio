/**
 * @file client.ts
 * @description A small client for a running `noxio serve`, used by the CLI and
 * the MCP bridge. Finds the server from --url/--token, NOXIO_URL/NOXIO_TOKEN,
 * or this machine's config.json.
 */

import fs from 'fs';
import path from 'path';
import { noxioHome } from '../kernel/config';
import { readNdjson, readSse } from '../providers/sse';

export interface ClientTarget { url: string; token: string }

export function findServer(flags: { url?: string; token?: string; config?: string } = {}): ClientTarget {
  let url = flags.url ?? process.env.NOXIO_URL;
  let token = flags.token ?? process.env.NOXIO_TOKEN;
  if (!url || !token) {
    const file = flags.config ?? path.join(noxioHome(), 'config.json');
    if (fs.existsSync(file)) {
      const c = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      const hosts = Array.isArray(c.server?.host) ? c.server.host : [c.server?.host ?? '127.0.0.1'];
      const host = hosts.includes('127.0.0.1') || hosts.includes('0.0.0.0') || hosts.includes('::') ? '127.0.0.1' : hosts[0];
      url = url ?? `http://${host}:${c.server?.port ?? 11200}`;
      token = token ?? c.token;
    }
  }
  if (!url || !token) throw new Error('no Noxio server found: run `noxio serve` here, or set NOXIO_URL and NOXIO_TOKEN');
  return { url: url.replace(/\/$/, ''), token };
}

export class NoxioClient {
  constructor(public target: ClientTarget) {}

  async call<T = any>(pathname: string, init: RequestInit = {}): Promise<T> {
    let res: Response;
    try {
      res = await fetch(this.target.url + pathname, {
        ...init,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.target.token}`, ...(init.headers ?? {}) },
      });
    } catch {
      throw new Error(`can't reach Noxio at ${this.target.url}`);
    }
    const body = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) throw new Error(body?.error?.message ?? `HTTP ${res.status}`);
    return body as T;
  }

  get<T = any>(p: string) { return this.call<T>(p); }
  post<T = any>(p: string, body: unknown = {}) { return this.call<T>(p, { method: 'POST', body: JSON.stringify(body) }); }

  /** Streams a chat; calls onText / onReasoning as deltas arrive. Returns the full text. */
  async chatStream(model: string, messages: unknown[], on: { text?: (t: string) => void; reasoning?: (t: string) => void; comment?: (t: string) => void } = {}, signal?: AbortSignal): Promise<string> {
    const res = await fetch(`${this.target.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.target.token}` },
      body: JSON.stringify({ model, messages, stream: true }),
      signal,
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as any;
      throw new Error(body?.error?.message ?? `HTTP ${res.status}`);
    }
    let text = '';
    for await (const c of readSse(res.body!)) {
      if (c.error) throw new Error(c.error.message);
      const d = c.choices?.[0]?.delta ?? {};
      if (d.reasoning) on.reasoning?.(d.reasoning);
      if (d.content) { text += d.content; on.text?.(d.content); }
    }
    return text;
  }

  /** Follows a job's events (NDJSON) after `after`. */
  async *events(id: string, after = 0, follow = true): AsyncGenerator<any> {
    const res = await fetch(`${this.target.url}/noxio/jobs/${encodeURIComponent(id)}/events?after=${after}${follow ? '&follow=1' : ''}`, {
      headers: { authorization: `Bearer ${this.target.token}` },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    for await (const ev of readNdjson(res.body!)) if (ev.type !== 'ping') yield ev;
  }
}
