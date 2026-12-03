/**
 * @file browser.ts
 * @description The `browser` tool for chat models on a node: a headless
 * Edge/Chrome driven over the DevTools protocol (built-in WebSocket, no extra
 * packages, no browser download). One browser per node process, its own
 * profile under the Noxio home, closed after 10 idle minutes.
 *
 * Actions: open a URL, click / type into a numbered element from the last page
 * listing, scroll, back, screenshot (returned as a data: URL for the model to
 * see). Like read_page, it only opens public sites: a page on this machine, the
 * local network or Tailscale is refused, also when a click lands there.
 */

import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { checkPublic } from '../agent/web-tools';

const IDLE_MS = 10 * 60_000;
const TEXT_CHARS = 5000;
const MAX_ELEMENTS = 60;

function findBrowser(): string | undefined {
  const c = process.platform === 'win32'
    ? [
      `${process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'}\\Microsoft\\Edge\\Application\\msedge.exe`,
      `${process.env.ProgramFiles ?? 'C:\\Program Files'}\\Microsoft\\Edge\\Application\\msedge.exe`,
      `${process.env.ProgramFiles ?? 'C:\\Program Files'}\\Google\\Chrome\\Application\\chrome.exe`,
    ]
    : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge', '/snap/bin/chromium', '/opt/brave.com/brave/brave'];
  return c.find((p) => fs.existsSync(p));
}

/** Lists the page's visible interactive elements, numbering them with data-noxio-n. Runs in the page. */
const SNAPSHOT_JS = `(() => {
  const vis = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  document.querySelectorAll('[data-noxio-n]').forEach((e) => e.removeAttribute('data-noxio-n'));
  const els = [...document.querySelectorAll('a[href], button, input:not([type=hidden]), textarea, select, [role=button], [role=link], [onclick]')].filter(vis).slice(0, ${MAX_ELEMENTS});
  const list = els.map((e, i) => {
    e.setAttribute('data-noxio-n', String(i + 1));
    const tag = e.tagName.toLowerCase();
    const label = (e.innerText || e.value || e.getAttribute('aria-label') || e.getAttribute('placeholder') || e.getAttribute('title') || e.getAttribute('name') || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
    const kind = tag === 'input' ? 'input:' + (e.type || 'text') : tag;
    const href = tag === 'a' ? ' -> ' + (e.getAttribute('href') || '').slice(0, 80) : '';
    return '[' + (i + 1) + '] ' + kind + ' "' + label + '"' + href;
  });
  return { title: document.title, url: location.href, text: (document.body ? document.body.innerText : '').replace(/\\n{3,}/g, '\\n\\n').slice(0, ${TEXT_CHARS}), elements: list };
})()`;

class Browser {
  private proc?: ChildProcess;
  private ws?: WebSocket;
  private seq = 0;
  private waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private loadWaiters: (() => void)[] = [];
  private idle?: NodeJS.Timeout;

  constructor(private home: string) {}

  private touch(): void {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.close(), IDLE_MS);
    this.idle.unref?.();
  }

  close(): void {
    clearTimeout(this.idle);
    try { this.ws?.close(); } catch { /* closed */ }
    try { this.proc?.kill(); } catch { /* gone */ }
    this.ws = undefined;
    this.proc = undefined;
  }

  private async start(): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    this.close();
    const exe = findBrowser();
    if (!exe) throw new Error('no Edge or Chrome found on this machine');
    const profile = path.join(this.home, 'browser-profile');
    fs.mkdirSync(profile, { recursive: true });
    const proc = spawn(exe, [
      '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', '--window-size=1280,900', 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    this.proc = proc;
    const port = await new Promise<number>((resolve, reject) => {
      let err = '';
      const t = setTimeout(() => reject(new Error(`the browser did not start: ${err.slice(-300)}`)), 20_000);
      proc.stderr!.on('data', (d: Buffer) => {
        err += d.toString();
        const m = err.match(/DevTools listening on ws:\/\/[^:]+:(\d+)\//);
        if (m) { clearTimeout(t); resolve(Number(m[1])); }
      });
      proc.on('exit', (code) => { clearTimeout(t); reject(new Error(`the browser exited (${code}): ${err.slice(-300)}`)); });
    });
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as { type: string; webSocketDebuggerUrl: string }[];
    const page = targets.find((t) => t.type === 'page');
    if (!page) throw new Error('the browser has no page');
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error('could not connect to the browser')); });
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.id && this.waiting.has(m.id)) {
        const w = this.waiting.get(m.id)!;
        this.waiting.delete(m.id);
        if (m.error) w.reject(new Error(m.error.message)); else w.resolve(m.result);
      } else if (m.method === 'Page.loadEventFired') {
        const ws2 = this.loadWaiters.splice(0);
        ws2.forEach((f) => f());
      }
    };
    ws.onclose = () => { for (const w of this.waiting.values()) w.reject(new Error('the browser closed')); this.waiting.clear(); };
    this.ws = ws;
    await this.send('Page.enable');
    await this.send('Runtime.enable');
  }

  private send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.ws!.send(JSON.stringify({ id, method, params }));
      setTimeout(() => { if (this.waiting.delete(id)) reject(new Error(`${method} timed out`)); }, 30_000);
    });
  }

  private waitLoad(ms: number): Promise<void> {
    return new Promise((resolve) => { const t = setTimeout(resolve, ms); this.loadWaiters.push(() => { clearTimeout(t); resolve(); }); });
  }

  private async evaluate(expression: string): Promise<any> {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'script error');
    return r.result?.value;
  }

  /** After anything that may navigate: refuse private addresses, then describe the page. */
  private async snapshot(): Promise<unknown> {
    await new Promise((r) => setTimeout(r, 400));
    const href = String(await this.evaluate('location.href'));
    if (/^https?:/.test(href)) {
      try { await checkPublic(new URL(href)); } catch (err) {
        await this.send('Page.navigate', { url: 'about:blank' });
        return { error: `blocked: ${(err as Error).message}` };
      }
    }
    return this.evaluate(SNAPSHOT_JS);
  }

  private async element(n: unknown): Promise<string> {
    const sel = `[data-noxio-n="${Number(n)}"]`;
    const found = await this.evaluate(`!!document.querySelector('${sel}')`);
    if (!found) throw new Error(`no element [${n}] on this page; open or look at the page again for fresh numbers`);
    return sel;
  }

  async run(args: Record<string, any>): Promise<unknown> {
    await this.start();
    this.touch();
    const action = String(args.action ?? '');
    switch (action) {
      case 'open': {
        const url = new URL(/^[a-z]+:\/\//i.test(String(args.url ?? '')) ? String(args.url) : `https://${args.url}`);
        await checkPublic(url);
        const loaded = this.waitLoad(20_000);
        await this.send('Page.navigate', { url: url.toString() });
        await loaded;
        return this.snapshot();
      }
      case 'click': {
        const sel = await this.element(args.n);
        const loaded = this.waitLoad(3000);
        await this.evaluate(`(() => { const e = document.querySelector('${sel}'); e.scrollIntoView({ block: 'center' }); e.click(); })()`);
        await loaded;
        return this.snapshot();
      }
      case 'type': {
        const sel = await this.element(args.n);
        const text = JSON.stringify(String(args.text ?? ''));
        await this.evaluate(`(() => {
          const e = document.querySelector('${sel}'); e.focus();
          const proto = e.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const set = Object.getOwnPropertyDescriptor(proto, 'value'); set && set.set ? set.set.call(e, ${text}) : (e.value = ${text});
          e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        if (args.submit) {
          const loaded = this.waitLoad(5000);
          await this.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
          await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
          await loaded;
        }
        return this.snapshot();
      }
      case 'scroll': {
        await this.evaluate(`window.scrollBy(0, ${args.direction === 'up' ? -700 : 700})`);
        return this.snapshot();
      }
      case 'back': {
        const loaded = this.waitLoad(5000);
        await this.evaluate('history.back()');
        await loaded;
        return this.snapshot();
      }
      case 'screenshot': {
        const shot = await this.send('Page.captureScreenshot', { format: 'jpeg', quality: 70 });
        const href = String(await this.evaluate('location.href'));
        return { url: href, image: `data:image/jpeg;base64,${shot.data}` };
      }
      default: return { error: "action must be open, click, type, scroll, back or screenshot" };
    }
  }
}

let shared: Browser | undefined;

/** Runs one browser action on this machine's shared headless browser. */
export async function runBrowser(home: string, args: Record<string, any>): Promise<unknown> {
  shared ??= new Browser(home || os.tmpdir());
  try { return await shared.run(args); } catch (err) { return { error: (err as Error).message }; }
}

export function closeBrowser(): void { shared?.close(); shared = undefined; }

export const BROWSER_TOOL_DEF = {
  type: 'function' as const,
  function: {
    name: 'browser',
    description: 'A real web browser on this machine (for sites that need clicking, forms or JavaScript; for plain reading use read_page). '
      + 'open {url} shows the page text and numbered elements; click {n} / type {n, text, submit?} use those numbers; scroll {direction: up|down}; back; '
      + 'screenshot lets you see the page. Clicking and typing wait for the user\'s OK: give a short label of what you click or fill in.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['open', 'click', 'type', 'scroll', 'back', 'screenshot'] },
        url: { type: 'string' }, n: { type: 'number' }, text: { type: 'string' }, submit: { type: 'boolean' },
        direction: { type: 'string', enum: ['up', 'down'] }, label: { type: 'string', description: 'what you click or fill in, e.g. "Search button"' },
      },
      required: ['action'],
    },
  },
};
