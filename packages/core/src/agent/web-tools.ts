/**
 * @file web-tools.ts
 * @description The orchestrator's web research tools: web_search (SearXNG on
 * localhost:8080 when it runs, else DuckDuckGo, else Wikipedia) and read_page
 * (fetches one public page as plain text). read_page refuses addresses on this
 * machine or the local / Tailscale network, so a model (or a page it read) can't
 * use it to reach the services the hub can reach.
 */

import { lookup } from 'dns/promises';
import { isIP } from 'net';
import type { AgentTool } from './tools';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { search } = require('../services/web-search') as { search: (q: string) => Promise<{ results: { title: string; url: string; snippet: string }[]; source: string } | { error: string }> };

const PAGE_CHARS = 6000;
const MAX_BYTES = 3_000_000;

/** True for loopback, private, link-local, CGNAT (Tailscale) and other non-public addresses. */
export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 6) {
    const v = ip.toLowerCase();
    if (v.startsWith('::ffff:')) return isPrivateAddress(v.slice(7));
    return v === '::1' || v === '::' || /^f[cd]/.test(v) || /^fe[89ab]/.test(v);
  }
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => Number.isNaN(n))) return true;
  const [a, b] = p;
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

/** HTML → readable text: drops scripts, styles and tags, keeps line breaks between blocks. */
const decode = (s: string) => s.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

export function htmlToText(html: string): { title: string; text: string } {
  const title = decode(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '').replace(/\s+/g, ' ').trim();
  const text = decode(html
    .replace(/<(head|script|style|noscript|svg|nav|footer|header|form|template)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' '))
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { title, text };
}

export async function checkPublic(url: URL): Promise<void> {
  if (!/^https?:$/.test(url.protocol)) throw new Error('only http(s) pages');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addrs = isIP(host) ? [host] : (await lookup(host, { all: true })).map((a) => a.address);
  if (!addrs.length || addrs.some(isPrivateAddress)) throw new Error('that address is on this machine or the local network; only public sites can be opened');
}

async function readPage(raw: string, signal?: AbortSignal): Promise<{ url: string; title: string; text: string; truncated: boolean }> {
  let url = new URL(raw);
  for (let hop = 0; hop < 5; hop++) {
    await checkPublic(url);
    const res = await fetch(url, {
      redirect: 'manual',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
      headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36', accept: 'text/html,text/plain;q=0.9,*/*;q=0.5' },
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) { url = new URL(res.headers.get('location')!, url); continue; }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const type = res.headers.get('content-type') ?? '';
    if (!/text\/|json|xml/.test(type)) throw new Error(`not a text page (${type || 'unknown type'})`);
    const reader = res.body!.getReader();
    const chunks: Uint8Array[] = []; let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value); size += value.length;
      if (size > MAX_BYTES) { await reader.cancel(); break; }
    }
    const body = Buffer.concat(chunks).toString('utf8');
    const { title, text } = /html/.test(type) ? htmlToText(body) : { title: '', text: body };
    return { url: url.toString(), title, text: text.slice(0, PAGE_CHARS), truncated: text.length > PAGE_CHARS };
  }
  throw new Error('too many redirects');
}

export function webTools(): AgentTool[] {
  return [
    {
      name: 'web_search',
      description: 'Search the web. Returns titles, links and snippets. For research: search, then read_page the 2–3 best links, then answer with the links you used.',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      async run(args) {
        const q = String(args.query ?? '').trim();
        if (!q) return { error: 'empty query' };
        const r = await search(q);
        return 'error' in r ? r : { source: r.source, results: r.results.slice(0, 6) };
      },
    },
    {
      name: 'read_page',
      description: `Open a public web page and return its text (first ${PAGE_CHARS} characters).`,
      parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
      async run(args) {
        try { return await readPage(String(args.url ?? '')); } catch (err) { return { error: (err as Error).message }; }
      },
    },
  ];
}
