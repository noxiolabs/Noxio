/**
 * @file claude-code.ts
 * @description Claude through the user's Claude subscription, via the official
 * Claude Code CLI in headless mode (`claude -p`). Noxio never reads the CLI's
 * login token; it only runs the CLI. ANTHROPIC_API_KEY is removed from the
 * child's environment so a stray key can never turn this into paid API use.
 *
 * Limit handling (nothing here retries while limited, so nothing hangs):
 * - After every call the CLI reports usage of the 5-hour and 7-day windows.
 *   When a window is exhausted the provider is 'limited' until it resets, and
 *   every call fails fast with ProviderError(429, 'claude_limited', retryAfterMs).
 * - Background calls (jobs) also stop at a reserve level (default 60% of the
 *   5-hour window, 75% of the week) and at a daily count, so background work
 *   never locks the user out.
 * - Every call has a hard timeout; the process is killed when it passes.
 *
 * Model ids: 'claude' (CLI default), 'claude/opus', 'claude/sonnet', 'claude/haiku',
 * or 'claude/<full model id>'.
 */

import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import type { SettingsStore } from '../kernel/settings';
import {
  ChatCompletion, ChatOptions, ChatRequest, ChunkAccumulator, ModelInfo, Provider, ProviderError, ProviderStatus,
  chunk, contentText, newId,
} from './types';

export interface ClaudeCodeOptions {
  command: string;
  /** Extra args before ours, e.g. a script path when `command` is node. */
  commandArgs?: string[];
  workDir: string;
  timeoutSeconds: number;
  dailyBackgroundLimit: number;
  backgroundReserve: { fiveHour: number; sevenDay: number };
  defaultModel?: string;
  store: SettingsStore;
  /** For tests. */
  now?: () => number;
}

interface RateWindow { utilization?: number; resetsAt?: number; status?: string }
interface ClaudeState {
  limitedUntil?: number;
  limitReason?: string;
  windows?: { five_hour?: RateWindow; seven_day?: RateWindow };
  checkedAt?: number;
  usage?: { day: string; background: number; interactive: number };
}

const STATE_KEY = 'providers.claude';
const MODEL_ALIASES = ['opus', 'sonnet', 'haiku'];
const LIMIT_TEXT = /usage limit|limit reached|hit your limit|out of (extra )?usage|rate.?limit|weekly limit|5-hour limit/i;

/** Finds a reset time in a limit message: "...|1795794600" or "resets 3pm" / "resets at 3:30 pm". */
export function parseResetTime(text: string, now: number): number | undefined {
  const epoch = text.match(/\|(\d{10})\b/);
  if (epoch) return Number(epoch[1]) * 1000;
  const m = text.match(/resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i);
  if (!m) return undefined;
  let hour = Number(m[1]) % 12;
  if (m[3].toLowerCase() === 'pm') hour += 12;
  const d = new Date(now);
  d.setHours(hour, Number(m[2] ?? 0), 0, 0);
  if (d.getTime() <= now) d.setDate(d.getDate() + 1);
  return d.getTime();
}

/** Turns an OpenAI message list into a system prompt + one prompt for `claude -p`. */
export function toPrompt(req: ChatRequest): { system?: string; prompt: string } {
  const system = req.messages.filter((m) => m.role === 'system').map((m) => contentText(m.content)).join('\n\n') || undefined;
  const turns = req.messages.filter((m) => m.role !== 'system');
  if (turns.length === 1 && turns[0].role === 'user') return { system, prompt: contentText(turns[0].content) };
  const label = { user: 'User', assistant: 'Assistant', tool: 'Tool result' } as const;
  const lines = turns.map((m) => `${label[m.role as keyof typeof label] ?? m.role}: ${contentText(m.content)}`);
  return { system, prompt: `${lines.join('\n\n')}\n\nReply as the Assistant to the last User message.` };
}

export function createClaudeCodeProvider(opts: ClaudeCodeOptions): Provider & {
  status(): ProviderStatus;
  state(): ClaudeState;
} {
  const now = opts.now ?? Date.now;
  const today = () => new Date(now()).toISOString().slice(0, 10);
  const getState = (): ClaudeState => opts.store.get(STATE_KEY, {}) as ClaudeState;
  const setState = (patch: Partial<ClaudeState>) => opts.store.set(STATE_KEY, { ...getState(), ...patch });

  function usage(): NonNullable<ClaudeState['usage']> {
    const u = getState().usage;
    return u && u.day === today() ? u : { day: today(), background: 0, interactive: 0 };
  }

  function status(): ProviderStatus {
    const s = getState();
    if (s.limitedUntil && s.limitedUntil > now()) return { state: 'limited', until: s.limitedUntil, detail: s.limitReason };
    return { state: 'available' };
  }

  /** Throws if this call may not run now. */
  function admit(background: boolean): void {
    const st = status();
    if (st.state === 'limited') {
      throw new ProviderError(`Claude is limited until ${new Date(st.until!).toLocaleString()}`, 429, 'claude_limited', st.until! - now());
    }
    if (!background) return;
    const u = usage();
    if (u.background >= opts.dailyBackgroundLimit) {
      const midnight = new Date(now()); midnight.setHours(24, 0, 0, 0);
      throw new ProviderError(`daily background limit of ${opts.dailyBackgroundLimit} Claude calls reached`, 429, 'claude_daily_cap', midnight.getTime() - now());
    }
    const w = getState().windows ?? {};
    const checks: [RateWindow | undefined, number, string][] = [
      [w.five_hour, opts.backgroundReserve.fiveHour, '5-hour'],
      [w.seven_day, opts.backgroundReserve.sevenDay, '7-day'],
    ];
    for (const [win, max, name] of checks) {
      if (win?.utilization !== undefined && win.utilization >= max && (win.resetsAt ?? 0) * 1000 > now()) {
        throw new ProviderError(
          `Claude ${name} window is ${Math.round(win.utilization * 100)}% used; background work stops at ${Math.round(max * 100)}% to keep the rest for you`,
          429, 'claude_reserve', win.resetsAt! * 1000 - now(),
        );
      }
    }
  }

  function recordRateLimit(info: any): void {
    const windows = { ...(getState().windows ?? {}), ...(info?.unifiedWindows ?? {}) };
    const patch: Partial<ClaudeState> = { windows, checkedAt: now() };
    if (info?.status && !/^allowed/.test(info.status) && info.resetsAt) {
      patch.limitedUntil = info.resetsAt * 1000;
      patch.limitReason = `${info.rateLimitType ?? 'usage'} limit`;
    }
    setState(patch);
  }

  function modelArg(model: string): string | undefined {
    if (model === 'claude') return opts.defaultModel;
    return model.slice('claude/'.length) || opts.defaultModel;
  }

  return {
    id: 'claude',
    handles: (model) => model === 'claude' || model.startsWith('claude/'),
    status,
    state: getState,

    async listModels(): Promise<ModelInfo[]> {
      return ['claude', ...MODEL_ALIASES.map((a) => `claude/${a}`)].map((id) => ({ id, provider: 'claude' }));
    },

    chat(req: ChatRequest, chatOpts: ChatOptions = {}): Promise<ChatCompletion> {
      const background = !!chatOpts.background;
      try { admit(background); } catch (err) { return Promise.reject(err); }

      const { system, prompt } = toPrompt(req);
      const args = [
        ...(opts.commandArgs ?? []),
        '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
        '--tools', '', '--strict-mcp-config', '--no-session-persistence',
      ];
      const model = modelArg(req.model);
      if (model) args.push('--model', model);
      if (system) args.push('--append-system-prompt', system);

      fs.mkdirSync(opts.workDir, { recursive: true });
      const env = { ...process.env };
      delete env.ANTHROPIC_API_KEY;
      delete env.CLAUDECODE;

      const u = usage();
      opts.store.set(STATE_KEY, { ...getState(), usage: { ...u, [background ? 'background' : 'interactive']: u[background ? 'background' : 'interactive'] + 1 } });

      return new Promise((resolve, reject) => {
        const child = spawn(opts.command, args, { cwd: opts.workDir, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        const cid = newId();
        const acc = new ChunkAccumulator();
        const send = (c: ReturnType<typeof chunk>) => { acc.add(c); chatOpts.onChunk?.(c); };
        send(chunk(cid, req.model, { role: 'assistant' }));

        let settled = false;
        let streamedText = false;
        let stderr = '';
        let buf = '';
        let result: any = null;
        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          chatOpts.signal?.removeEventListener('abort', onAbort);
          if (!child.killed && child.exitCode === null) child.kill();
          if (err) reject(err);
          else resolve(acc.result({ provider: 'claude', ...(result?.modelUsed ? { note: result.modelUsed } : {}) }));
        };
        const timer = setTimeout(() => finish(new ProviderError(`Claude call timed out after ${opts.timeoutSeconds}s`, 504, 'timeout')), opts.timeoutSeconds * 1000);
        const onAbort = () => finish(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        chatOpts.signal?.addEventListener('abort', onAbort);

        child.on('error', (err) => finish(new ProviderError(`could not run '${opts.command}': ${err.message}`, 503, 'engine_unavailable')));
        child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
        child.stdout.on('data', (d) => {
          buf += d;
          let nl: number;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            let o: any;
            try { o = JSON.parse(line); } catch { continue; }
            if (o.type === 'stream_event' && o.event?.type === 'content_block_delta' && o.event.delta?.type === 'text_delta') {
              streamedText = true;
              send(chunk(cid, req.model, { content: o.event.delta.text }));
            } else if (o.type === 'system' && o.subtype === 'init' && o.model) {
              result = { ...(result ?? {}), modelUsed: o.model };
            } else if (o.type === 'rate_limit_event') {
              recordRateLimit(o.rate_limit_info);
            } else if (o.type === 'result') {
              result = { ...(result ?? {}), ...o };
            }
          }
        });
        child.on('close', (code) => {
          if (settled) return;
          const text: string = typeof result?.result === 'string' ? result.result : '';
          if (!result || result.is_error || code !== 0) {
            const msg = text || stderr.trim() || `claude exited with code ${code}`;
            if (LIMIT_TEXT.test(msg)) {
              const windowReset = getState().windows?.five_hour?.resetsAt;
              const until = parseResetTime(msg, now()) ?? (windowReset ? windowReset * 1000 : undefined);
              // Unknown or past reset time: assume an hour rather than retrying in a loop.
              const safeUntil = until && until > now() ? until : now() + 3600_000;
              setState({ limitedUntil: safeUntil, limitReason: msg.slice(0, 200) });
              finish(new ProviderError(`Claude is limited until ${new Date(safeUntil).toLocaleString()}`, 429, 'claude_limited', safeUntil - now()));
            } else if (/overloaded|529|503/i.test(msg)) {
              finish(new ProviderError(`Claude is overloaded: ${msg.slice(0, 200)}`, 503, 'overloaded', 60_000));
            } else {
              finish(new ProviderError(`Claude failed: ${msg.slice(0, 300)}`, 502));
            }
            return;
          }
          if (!streamedText && text) send(chunk(cid, req.model, { content: text }));
          const inTok = (result.usage?.input_tokens ?? 0) + (result.usage?.cache_read_input_tokens ?? 0) + (result.usage?.cache_creation_input_tokens ?? 0);
          const outTok = result.usage?.output_tokens ?? 0;
          send(chunk(cid, req.model, {}, 'stop', { prompt_tokens: inTok, completion_tokens: outTok, total_tokens: inTok + outTok }));
          finish();
        });

        child.stdin.end(prompt);
      });
    },
  };
}

/** Default working folder for Claude calls: empty, so no project CLAUDE.md is picked up. */
export function claudeWorkDir(home: string): string {
  return path.join(home, 'claude-work');
}
