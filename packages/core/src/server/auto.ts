/**
 * @file auto.ts
 * @description The virtual model 'auto' for OpenAI-format clients that keep
 * their own conversation and tools (OpenCode). It brings the chat page's
 * hand-off to them: a session starts on the laptop model, a quick router call
 * moves real work to the PC's model, and the session then stays there.
 *
 * Built so it never slows the big model down:
 *   - The router only runs on a new user message while the session is on the
 *     laptop. It sees that message and a few words of the last reply, never the
 *     client's whole prompt (one short call to the laptop model, ~1 s).
 *   - Tool-call rounds (the request ends with a tool result) and every turn of
 *     a session that is on the PC skip the router: a map lookup, then straight
 *     through on the same path as naming the model directly.
 *
 * Mentions at the start of a message move a session by hand: @noxio or
 * @laptop (laptop model), @pc (the PC's default), @<node>, @model@node, @claude.
 * When the PC needs the user's OK first (it's in use on another system), the
 * reply says so and parks the job; "approve" as the next message lets it run.
 *
 * Sessions are keyed by the client's session header (OpenCode sends
 * x-session-id), else by the first user message, and kept for a week.
 */

import crypto from 'crypto';
import type http from 'http';
import type { ChatMessage, ChatRequest } from '../providers/types';
import type { SettingsStore } from '../kernel/settings';

export const AUTO_MODEL = 'auto';

const KEEP_MS = 7 * 24 * 3600_000;
const MAX_SESSIONS = 300;
const APPROVE = /^(approve|approved|yes|y|ok|okay|go|go ahead|do it)\b/i;

export interface AutoSession {
  target: string;
  at: number;
  /** A job parked until the user approves it, and the model it runs on. */
  pendingJob?: string;
  pendingTarget?: string;
}

export interface AutoDecision {
  /** The model id to run (the laptop model, model@node, claude …). */
  target: string;
  /** True when this request starts a new user turn (not a tool-call round). */
  newTurn: boolean;
  why: 'continuing' | 'sticky' | 'mention' | 'router' | 'approved' | 'router failed';
  /** Resume this parked job instead of sending the request again. */
  approveJob?: string;
  /** The request's messages, with a leading @mention removed. */
  messages: ChatMessage[];
}

export interface AutoDeps {
  /** The laptop model (the orchestrator's model). */
  laptop: () => string;
  /** The PC's default model as model@node, if there is one. */
  pc: () => string | undefined;
  /** Who a mention means (same names as the chat page), or an error. */
  resolve: (name: string) => string | { error: string };
  /** The quick router call: does this message need the PC? */
  classify: (message: string, previousReply: string) => Promise<'laptop' | 'pc'>;
  cancelJob: (id: string) => void;
  settings?: SettingsStore;
  log: (m: string) => void;
}

/** Plain text of a message's content (string or content parts). */
export function textOf(content: ChatMessage['content']): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as any[]).map((p) => (p?.type === 'text' ? String(p.text ?? '') : '')).join('\n');
}

/** The client's session id from its headers, else a hash of the first user message. */
export function autoSessionKey(headers: http.IncomingHttpHeaders, messages: ChatMessage[]): string {
  for (const h of ['x-session-id', 'x-opencode-session-id', 'x-session-affinity']) {
    const v = headers[h];
    if (typeof v === 'string' && v.trim()) return `h:${v.trim().slice(0, 100)}`;
  }
  const first = messages.find((m) => m.role === 'user');
  return `m:${crypto.createHash('sha1').update(first ? textOf(first.content) : '').digest('hex').slice(0, 20)}`;
}

/** Removes a leading "@name " from the last message (copying, never mutating the request). */
function stripMention(messages: ChatMessage[], mention: string): ChatMessage[] {
  const last = messages[messages.length - 1];
  let content: ChatMessage['content'] = last.content;
  if (typeof content === 'string') content = content.replace(mention, '').trimStart() || content;
  else if (Array.isArray(content)) {
    let done = false;
    content = (content as any[]).map((p) => {
      if (done || p?.type !== 'text') return p;
      done = true;
      return { ...p, text: String(p.text ?? '').replace(mention, '').trimStart() || p.text };
    }) as ChatMessage['content'];
  }
  return [...messages.slice(0, -1), { ...last, content }];
}

export class AutoRouter {
  private sessions = new Map<string, AutoSession>();
  private saveTimer?: NodeJS.Timeout;

  constructor(private d: AutoDeps) {
    const saved = d.settings?.get('autoSessions', {}) ?? {};
    const now = Date.now();
    for (const [k, s] of Object.entries(saved as Record<string, AutoSession>)) {
      if (s && typeof s.target === 'string' && now - s.at < KEEP_MS) this.sessions.set(k, { target: s.target, at: s.at });
    }
  }

  get(key: string): AutoSession | undefined {
    return this.sessions.get(key);
  }

  /** Decides who answers this request. Only a new laptop-session turn calls the router. */
  async route(req: ChatRequest, key: string): Promise<AutoDecision> {
    const messages = req.messages;
    const laptop = this.d.laptop();
    const s = this.sessions.get(key);
    const last = messages[messages.length - 1];

    // A tool-call round (or anything not ending in a user message): same model, no questions.
    if (!last || last.role !== 'user') {
      if (s) s.at = Date.now();
      return { target: s?.target ?? laptop, newTurn: false, why: 'continuing', messages };
    }

    const text = textOf(last.content).trim();

    if (s?.pendingJob) {
      const job = s.pendingJob;
      const target = s.pendingTarget ?? s.target;
      s.pendingJob = undefined;
      s.pendingTarget = undefined;
      if (APPROVE.test(text)) {
        this.set(key, target);
        return { target, newTurn: true, why: 'approved', approveJob: job, messages };
      }
      try { this.d.cancelJob(job); } catch { /* already gone */ }
    }

    const m = text.match(/^@(\S+)\s*/);
    if (m) {
      const name = m[1];
      const lower = name.toLowerCase();
      const t = lower === 'noxio' || lower === 'laptop' ? laptop
        : lower === 'pc' ? (this.d.pc() ?? { error: 'no PC model set up' })
        : this.d.resolve(name);
      if (typeof t === 'string') {
        const target = t === 'noxio' ? laptop : t;
        this.set(key, target);
        return { target, newTurn: true, why: 'mention', messages: stripMention(messages, m[0]) };
      }
    }

    // Already handed to a bigger model: stays there (like the chat page) until a mention moves it.
    if (s && s.target !== laptop) {
      s.at = Date.now();
      return { target: s.target, newTurn: true, why: 'sticky', messages };
    }

    const pc = this.d.pc();
    if (!pc) { this.set(key, laptop); return { target: laptop, newTurn: true, why: 'router', messages }; }
    let prev = '';
    for (let i = messages.length - 2; i >= 0; i--) {
      if (messages[i].role === 'assistant' && textOf(messages[i].content).trim()) { prev = textOf(messages[i].content).trim(); break; }
    }
    try {
      const pick = await this.d.classify(text.slice(0, 2000), prev.slice(0, 300));
      const target = pick === 'pc' ? pc : laptop;
      this.set(key, target);
      return { target, newTurn: true, why: 'router', messages };
    } catch (err) {
      this.d.log(`auto: router failed (${(err as Error).message}); answering on the laptop`);
      this.set(key, laptop);
      return { target: laptop, newTurn: true, why: 'router failed', messages };
    }
  }

  /** Parks a job that needs the user's OK; "approve" as the next message resumes it. */
  park(key: string, jobId: string, target: string): void {
    const s = this.sessions.get(key) ?? { target, at: Date.now() };
    s.pendingJob = jobId;
    s.pendingTarget = target;
    this.sessions.set(key, s);
  }

  private set(key: string, target: string): void {
    const prev = this.sessions.get(key);
    this.sessions.set(key, { ...prev, target, at: Date.now() });
    if (prev?.target !== target) this.save();
  }

  private save(): void {
    if (!this.d.settings || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      const now = Date.now();
      const keep = [...this.sessions.entries()].filter(([, s]) => now - s.at < KEEP_MS).sort((a, b) => b[1].at - a[1].at).slice(0, MAX_SESSIONS);
      this.sessions = new Map(keep);
      this.d.settings!.set('autoSessions', Object.fromEntries(keep.map(([k, s]) => [k, { target: s.target, at: s.at }])));
    }, 1000);
    this.saveTimer.unref?.();
  }
}

export const ROUTER_PROMPT = [
  'You route messages in a coding assistant between two models.',
  'LAPTOP: a small, fast model. Greetings, quick questions, short factual answers, looking at one file, running one simple command, checking the PC\'s status.',
  'PC: a big, much smarter model (may take a minute to start). Writing or changing code, multi-step tasks, debugging, refactoring, analysis, careful or long answers, research, anything uncensored, copying or moving files.',
  'If unsure, answer PC. Reply with one word: LAPTOP or PC.',
].join('\n');
