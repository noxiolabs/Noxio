/**
 * @file http.ts
 * @description A small router on node:http (no framework, no dependencies):
 * path params, JSON bodies with a size cap, token auth, client allowlist,
 * OpenAI-style error bodies, SSE and NDJSON streaming helpers.
 */

import http from 'http';
import crypto from 'crypto';

export interface Req {
  raw: http.IncomingMessage;
  method: string;
  path: string;
  params: Record<string, string>;
  query: URLSearchParams;
  ip: string;
  body: () => Promise<any>;
}

export type Handler = (req: Req, res: http.ServerResponse) => Promise<void> | void;

interface Route { method: string; parts: string[]; handler: Handler; open: boolean }

export class HttpError extends Error {
  constructor(public status: number, message: string, public code = 'error', public headers: Record<string, string> = {}) {
    super(message);
  }
}

export function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) { res.end(); return; }
  const data = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...headers });
  res.end(data);
}

export function sendError(res: http.ServerResponse, status: number, message: string, code = 'error', headers: Record<string, string> = {}): void {
  sendJson(res, status, { error: { message, type: code, code } }, headers);
}

/** Starts an SSE response. Returns a writer; `ping()` keeps idle proxies from closing it. */
export function startSse(res: http.ServerResponse) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  return {
    data: (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`),
    comment: (text: string) => res.write(`: ${text}\n\n`),
    done: () => { res.write('data: [DONE]\n\n'); res.end(); },
  };
}

export function startNdjson(res: http.ServerResponse) {
  res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
  return {
    line: (obj: unknown) => res.write(JSON.stringify(obj) + '\n'),
    end: () => res.end(),
  };
}

function readBody(req: http.IncomingMessage, limit: number): Promise<any> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, `request body over ${limit} bytes`, 'too_large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new HttpError(400, 'body is not valid JSON', 'invalid_request')); }
    });
    req.on('error', reject);
  });
}

/** Constant-time token comparison. */
export function tokenMatches(given: string | undefined, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function normaliseIp(ip: string | undefined): string {
  return (ip ?? '').replace(/^::ffff:/, '');
}

function isLoopback(ip: string): boolean {
  return ip === '127.0.0.1' || ip === '::1' || ip.startsWith('127.');
}

export interface RouterOptions {
  token: string;
  allowedClients: string[];
  bodyLimit?: number;
  log?: (msg: string) => void;
}

export class Router {
  private routes: Route[] = [];
  constructor(private opts: RouterOptions) {}

  /** Adds a route. `open` routes skip the token (only /health should be open). */
  on(method: string, pattern: string, handler: Handler, open = false): void {
    this.routes.push({ method: method.toUpperCase(), parts: pattern.split('/').filter(Boolean), handler, open });
  }

  private match(method: string, path: string): { route: Route; params: Record<string, string> } | null {
    const parts = path.split('/').filter(Boolean);
    for (const route of this.routes) {
      if (route.method !== method || route.parts.length !== parts.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < parts.length; i++) {
        const p = route.parts[i];
        if (p.startsWith(':')) params[p.slice(1)] = decodeURIComponent(parts[i]);
        else if (p !== parts[i]) { ok = false; break; }
      }
      if (ok) return { route, params };
    }
    return null;
  }

  handle = async (raw: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const url = new URL(raw.url ?? '/', 'http://x');
    const method = (raw.method ?? 'GET').toUpperCase();
    const ip = normaliseIp(raw.socket.remoteAddress);
    try {
      if (!isLoopback(ip) && this.opts.allowedClients.length && !this.opts.allowedClients.includes(ip)) {
        throw new HttpError(403, `client ${ip} is not allowed`, 'forbidden');
      }
      const m = this.match(method, url.pathname);
      if (!m) throw new HttpError(404, `no route for ${method} ${url.pathname}`, 'not_found');
      if (!m.route.open) {
        const auth = raw.headers.authorization;
        // Bearer (OpenAI clients, ANTHROPIC_AUTH_TOKEN), x-api-key (ANTHROPIC_API_KEY), or x-noxio-token.
        const given = auth?.startsWith('Bearer ') ? auth.slice(7) : ((raw.headers['x-api-key'] ?? raw.headers['x-noxio-token']) as string | undefined);
        if (!tokenMatches(given, this.opts.token)) throw new HttpError(401, 'missing or wrong token', 'unauthorized');
      }
      const req: Req = {
        raw, method, path: url.pathname, params: m.params, query: url.searchParams, ip,
        body: () => readBody(raw, this.opts.bodyLimit ?? 50 * 1024 * 1024),
      };
      await m.route.handler(req, res);
    } catch (err) {
      const e = err as HttpError & { retryAfterMs?: number };
      const status = typeof e.status === 'number' ? e.status : 500;
      const headers = { ...(e.headers ?? {}) };
      if (e.retryAfterMs) headers['retry-after'] = String(Math.ceil(e.retryAfterMs / 1000));
      if (status >= 500) this.opts.log?.(`${method} ${url.pathname} failed: ${e.stack ?? e.message}`);
      if (!res.headersSent) sendError(res, status, e.message, e.code ?? 'error', headers);
      else res.end();
    }
  };
}
