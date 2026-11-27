/**
 * @file ollama-process.ts
 * @description Keeps `ollama serve` running when the core is asked to manage
 * it (`ollama.manage: true`). Needed on machines that boot unattended: the
 * Windows Ollama app only starts when someone logs in. If an Ollama is
 * already answering at the configured URL, it is used as is and left alone.
 */

import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import path from 'path';

export interface OllamaProcessOptions {
  url: string;
  command?: string;
  /** OLLAMA_MODELS: where the models live (e.g. a shared drive). */
  modelsDir?: string;
  env?: Record<string, string>;
  logFile: string;
  log: (m: string) => void;
}

async function reachable(url: string): Promise<boolean> {
  try {
    const r = await fetch(`${url.replace(/\/$/, '')}/api/version`, { signal: AbortSignal.timeout(2000) });
    return r.ok;
  } catch {
    return false;
  }
}

export class OllamaProcess {
  private child?: ChildProcess;
  private stopped = false;
  private backoff = 2000;
  private timer?: NodeJS.Timeout;
  state: 'external' | 'running' | 'starting' | 'stopped' | 'failed' = 'stopped';
  lastError?: string;

  constructor(private opts: OllamaProcessOptions) {}

  async start(): Promise<void> {
    this.stopped = false;
    if (await reachable(this.opts.url)) {
      this.state = 'external';
      this.opts.log(`ollama: already running at ${this.opts.url}; using it`);
      return;
    }
    this.spawnOnce();
    for (let i = 0; i < 40 && !(await reachable(this.opts.url)); i++) await new Promise((r) => setTimeout(r, 250));
  }

  private spawnOnce(): void {
    if (this.stopped) return;
    const u = new URL(this.opts.url);
    const env: NodeJS.ProcessEnv = { ...process.env, ...this.opts.env, OLLAMA_HOST: `${u.hostname}:${u.port || 11434}` };
    if (this.opts.modelsDir) env.OLLAMA_MODELS = this.opts.modelsDir;
    fs.mkdirSync(path.dirname(this.opts.logFile), { recursive: true });
    const out = fs.openSync(this.opts.logFile, 'a');
    this.state = 'starting';
    const started = Date.now();
    const child = spawn(this.opts.command ?? 'ollama', ['serve'], { env, stdio: ['ignore', out, out], windowsHide: true });
    this.child = child;
    child.on('spawn', () => {
      this.state = 'running';
      this.opts.log(`ollama: started (pid ${child.pid}, models: ${env.OLLAMA_MODELS ?? 'default'})`);
    });
    child.on('error', (err) => {
      this.state = 'failed';
      this.lastError = `can't run '${this.opts.command ?? 'ollama'}': ${err.message}`;
      this.opts.log(`ollama: ${this.lastError}`);
    });
    child.on('exit', (code, sig) => {
      fs.closeSync(out);
      this.child = undefined;
      if (this.stopped) { this.state = 'stopped'; return; }
      // A crash soon after start backs off; a long run resets the delay.
      this.backoff = Date.now() - started > 60_000 ? 2000 : Math.min(this.backoff * 2, 60_000);
      this.state = 'failed';
      this.lastError = `exited (${sig ?? code})`;
      this.opts.log(`ollama: exited (${sig ?? code}); restarting in ${this.backoff / 1000}s`);
      this.timer = setTimeout(() => this.spawnOnce(), this.backoff);
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    const c = this.child;
    if (!c) return;
    await new Promise<void>((r) => { c.once('exit', () => r()); c.kill(); setTimeout(r, 5000); });
  }
}
