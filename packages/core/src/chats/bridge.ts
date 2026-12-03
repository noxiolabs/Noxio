/**
 * @file bridge.ts
 * @description Conversations on the chat page, run on the hub. A chat starts
 * with the orchestrator ('noxio'). When the user asks for real work, the
 * orchestrator calls hand_off and the chat is handed to that model: the
 * user's message and the whole chat go to it word for word, and its answer
 * streams back as its own message, labelled with who wrote it. Follow-ups stay
 * with that model until the user goes back (@noxio or the picker).
 *
 * Every model turn runs as an interactive job, so it queues fairly, wakes or
 * switches the PC when needed ("waiting" lines show why), and keeps running
 * when the page is closed. Turns survive a hub restart when they were on a job.
 *
 * Mentions at the start of a message pick who answers: @noxio, @claude,
 * @<node> (its default model), @laptop, or a full id like @qwen3.5:35b@xwin.
 * Slash commands (/approve, /pc …) always go to the orchestrator's code.
 *
 * Images: a user message can carry images (kept by the chat store). The laptop
 * model can't see them, so a message with images that would go to the
 * orchestrator goes straight to the vision model (the PC's default) instead.
 * Models get the most recent images inline; older ones are named, not re-sent.
 */

import type { Chat, ChatMsg, ChatStore } from './store';
import type { JobManager } from '../jobs/manager';
import { FINISHED, type JobStore } from '../jobs/store';
import { nodeIds, type AgentTool, type AgentToolContext } from '../agent/tools';
import { runAgent } from '../agent/orchestrator';
import type { ChatMessage } from '../providers/types';

export const BRIDGE_RULES = [
  'This conversation is on the Noxio chat page, which can hand the whole conversation to a bigger model.',
  '- When the user asks for real work (writing, coding, analysis, explanations, research, long answers, or anything uncensored), call hand_off with the best model for it, then stop. Do not answer it yourself and do not use send_job for it: their message goes to that model word for word with the whole chat, and its answer is shown to the user directly.',
  '- Use send_job only when the user explicitly asks for a background job (otherwise it is not offered).',
  '- Handle these yourself: the PC (power, switching), downloads, status and jobs, greetings and quick one-line questions.',
  '- For the PC, prefer the system it is already on when that one fits (switching OS takes minutes).',
].join('\n');

/** The user asked for a background job, so send_job stays available. */
const WANTS_JOB = /\b(jobs?|background|queue|later|overnight)\b/i;

function lastUserText(chat: Chat): string {
  for (let i = chat.messages.length - 1; i >= 0; i--) if (chat.messages[i].role === 'user') return String(chat.messages[i].content ?? '');
  return '';
}

export interface BridgeDeps {
  chats: ChatStore;
  manager: JobManager;
  jobs: JobStore;
  ctx: (origin: string) => AgentToolContext;
  /** Plugin tools for the orchestrator (downloads, …). */
  extraTools: () => AgentTool[];
  hasClaude: () => boolean;
  /** The model that answers messages with images when the orchestrator would ('model@node'). */
  visionTarget?: () => string | undefined;
  log: (m: string) => void;
}

/** How many of a chat's most recent images go to a model with each turn. */
export const MAX_SENT_IMAGES = 4;

export class HttpishError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

interface Running { ctrl: AbortController; job?: string }

export class ChatBridge {
  private running = new Map<string, Running>();

  constructor(private d: BridgeDeps) {}

  isRunning(chatId: string): boolean {
    return this.running.has(chatId);
  }

  /**
   * Who a name means: 'noxio', 'claude', 'laptop' (its job model), a node id
   * (its default model), or a full 'model@node' id. Returns an error string
   * for names it can't place.
   */
  resolveTarget(name: string, model?: string): string | { error: string } {
    const ctx = this.d.ctx('chat');
    if (name === 'noxio') return 'noxio';
    if (name === 'claude') return this.d.hasClaude() ? 'claude' : { error: 'Claude is not set up on this hub' };
    if (name === 'laptop') return model || ctx.config.orchestrator.localJobModel || ctx.config.orchestrator.model;
    if (ctx.manager.nodes.has(name)) {
      const m = model || ctx.manager.nodeConfig(name)?.defaultModel;
      return m ? `${m}@${name}` : { error: `'${name}' has no default model; name one` };
    }
    if (name.includes('@') && ctx.manager.nodes.has(name.slice(name.lastIndexOf('@') + 1))) return name;
    return { error: `unknown target '${name}'. Known: noxio, ${[...nodeIds(ctx), ...(this.d.hasClaude() ? ['claude'] : [])].join(', ')}` };
  }

  /**
   * Adds the user's message and starts the reply in the background.
   * `images` are uploaded image files; they move into the chat store.
   */
  send(chatId: string, text: string, to?: string, images: string[] = []): ChatMsg {
    const chat = this.d.chats.get(chatId);
    if (!chat) throw new HttpishError(404, `no chat '${chatId}'`);
    if (this.running.has(chatId)) throw new HttpishError(409, 'a reply is still running in this chat; stop it first');
    let body = text.trim();
    if (!body && !images.length) throw new HttpishError(400, 'empty message');

    let responder = chat.responder;
    if (to) {
      const t = this.resolveTarget(to);
      if (typeof t !== 'string') throw new HttpishError(400, t.error);
      responder = t;
    }
    const mention = body.match(/^@(\S+)\s*/);
    if (mention) {
      const t = this.resolveTarget(mention[1]);
      if (typeof t === 'string') { responder = t; body = body.slice(mention[0].length).trim() || body; }
    }

    if (images.length && responder === 'noxio') {
      const v = this.d.visionTarget?.();
      if (v) responder = v;
    }
    let kept: string[] | undefined;
    if (images.length) {
      try { kept = images.map((p) => this.d.chats.keepImage(p)); } catch (err) { throw new HttpishError(400, (err as Error).message); }
    }
    const user = this.d.chats.add(chatId, { role: 'user', content: body, ...(kept ? { images: kept } : {}) });
    const r: Running = { ctrl: new AbortController() };
    this.running.set(chatId, r);
    this.d.chats.setChat(chatId, { title: chat.title || body.slice(0, 60) || 'image', responder }, true);
    void this.turn(chat, body, r)
      .catch((err) => this.d.log(`chat ${chatId}: ${(err as Error).message}`))
      .finally(() => { this.running.delete(chatId); this.d.chats.setChat(chatId, {}, false); });
    return user;
  }

  /** Stops the running reply (and its job). */
  stop(chatId: string): boolean {
    const r = this.running.get(chatId);
    if (!r) return false;
    r.ctrl.abort();
    if (r.job) { try { this.d.manager.cancel(r.job); } catch { /* already gone */ } }
    return true;
  }

  /** After a restart: picks up replies that were running on a job, marks the rest interrupted. */
  resume(): void {
    for (const s of this.d.chats.list()) {
      const chat = this.d.chats.get(s.id);
      if (!chat) continue;
      for (const msg of chat.messages) {
        if (msg.status !== 'streaming') continue;
        const job = msg.job ? this.d.jobs.get(msg.job) : undefined;
        if (!job) {
          this.d.chats.patch(chat.id, msg, { status: 'error', error: 'interrupted: the hub restarted', waiting: undefined, approve: undefined }, true);
          continue;
        }
        if (this.running.has(chat.id)) continue;
        const r: Running = { ctrl: new AbortController(), job: job.id };
        this.running.set(chat.id, r);
        this.d.chats.patch(chat.id, msg, { content: '' });
        this.d.chats.setChat(chat.id, {}, true);
        void this.follow(chat.id, msg, job.id, r)
          .finally(() => { this.running.delete(chat.id); this.d.chats.setChat(chat.id, {}, false); });
      }
    }
  }

  private async turn(chat: Chat, body: string, r: Running): Promise<void> {
    if (body.startsWith('/') || chat.responder === 'noxio') {
      const target = await this.agentTurn(chat, r);
      if (!target || r.ctrl.signal.aborted) return;
      this.d.chats.setChat(chat.id, { responder: target }, true);
      await this.modelTurn(chat, target, r);
      return;
    }
    await this.modelTurn(chat, chat.responder, r);
  }

  /** The orchestrator's turn. Returns the model it handed the chat to, if it did. */
  private async agentTurn(chat: Chat, r: Running): Promise<string | undefined> {
    const { chats } = this.d;
    const ctx = this.d.ctx(`chat:${chat.id}`);
    const msg = chats.add(chat.id, { role: 'assistant', content: '', by: 'noxio', status: 'streaming', steps: [] });
    let handoff: { to: string; reason?: string } | undefined;
    const handOff: AgentTool = {
      name: 'hand_off',
      description: "Hand this conversation to a bigger model. The user's message and the whole chat go to it word for word and its answer is shown to the user. After calling this, stop.",
      parameters: {
        type: 'object',
        properties: {
          to: { type: 'string', enum: [...nodeIds(ctx), ...(this.d.hasClaude() ? ['claude'] : [])] },
          model: { type: 'string', description: "model on that machine; omit for its default (not used for 'claude')" },
          reason: { type: 'string', description: 'a few words for the user, e.g. "coding task"' },
        },
        required: ['to'],
      },
      run: async (args) => {
        // Also takes send_job's argument names: the model sometimes calls send_job here (see aliases below).
        const job = (args.job && typeof args.job === 'object' ? args.job : {}) as Record<string, unknown>;
        const to = args.to ?? args.node ?? args.target ?? job.node ?? job.target;
        const model = args.model ?? job.model;
        if (!to) return { error: "hand_off needs 'to'" };
        const t = this.resolveTarget(String(to), model ? String(model) : undefined);
        if (typeof t !== 'string') return t;
        if (t === 'noxio') return { error: 'hand_off goes to another model, not to yourself' };
        handoff = { to: t, reason: args.reason ? String(args.reason) : undefined };
        return { ok: true, handed_to: t, instruction: 'Stop now; do not write anything else.' };
      },
    };
    const history: ChatMessage[] = [{ role: 'system', content: BRIDGE_RULES }, ...toHistory(chat, msg)];
    try {
      await runAgent(history, ctx, {
        signal: r.ctrl.signal,
        extraTools: [...this.d.extraTools(), handOff],
        stopAfterTools: () => !!handoff,
        handOff: true,
        // Small models reach for send_job when they should hand off; only offer it when the user asks for a job.
        ...(WANTS_JOB.test(lastUserText(chat)) ? {} : { withoutTools: ['send_job'], aliases: { send_job: 'hand_off' } }),
        onChunk: (c) => {
          const delta = c.choices?.[0]?.delta;
          if (delta?.content) chats.append(chat.id, msg, delta.content);
          if (delta?.reasoning?.trim()) chats.patch(chat.id, msg, { steps: [...(msg.steps ?? []), delta.reasoning.trim()] });
        },
      });
      chats.patch(chat.id, msg, { status: 'done', handoff }, true);
      return handoff?.to;
    } catch (err) {
      if (r.ctrl.signal.aborted) chats.patch(chat.id, msg, { status: 'stopped' }, true);
      else chats.patch(chat.id, msg, { status: 'error', error: (err as Error).message }, true);
      return undefined;
    }
  }

  /** A model's turn: the whole chat goes to it as an interactive job. */
  private async modelTurn(chat: Chat, model: string, r: Running): Promise<void> {
    const { chats } = this.d;
    const msg = chats.add(chat.id, { role: 'assistant', content: '', by: model, status: 'streaming', waiting: 'sending…' });
    const messages: ChatMessage[] = [
      { role: 'system', content: `You are ${model} in the user's Noxio setup. Earlier assistant replies in this chat may come from other models; answer the user's last message.` },
      ...toHistory(chat, msg, (n) => chats.imageDataUrl(n)),
    ];
    try {
      const job = await this.d.manager.submit({ model, messages, background: false, origin: `chat:${chat.id}`, title: `chat: ${chat.title.slice(0, 50)}` });
      r.job = job.id;
      chats.patch(chat.id, msg, { job: job.id }, true);
      if (r.ctrl.signal.aborted) { this.stop(chat.id); }
      await this.follow(chat.id, msg, job.id, r);
    } catch (err) {
      chats.patch(chat.id, msg, { status: 'error', error: (err as Error).message, waiting: undefined }, true);
    }
  }

  /** Streams a job's events into a message until the job finishes or the user stops it. */
  private async follow(chatId: string, msg: ChatMsg, jobId: string, r: Running): Promise<void> {
    const { chats, jobs } = this.d;
    let failed: string | undefined;
    await jobs.follow(jobId, 0, (ev) => {
      if (ev.type === 'delta') {
        if (msg.waiting || msg.approve) chats.patch(chatId, msg, { waiting: undefined, approve: undefined });
        if (ev.data?.content) chats.append(chatId, msg, ev.data.content);
      } else if (ev.type === 'status') {
        const s = ev.data?.status;
        if (s === 'needs-approval') chats.patch(chatId, msg, { waiting: ev.data?.reason ?? 'needs your OK', approve: jobId }, true);
        else if (s === 'running') chats.patch(chatId, msg, { waiting: msg.content ? undefined : 'thinking…', approve: undefined });
        else if (!FINISHED.includes(s)) chats.patch(chatId, msg, { waiting: ev.data?.reason ?? s, approve: undefined });
      } else if (ev.type === 'note') {
        const line = ev.data?.message;
        if (line) chats.patch(chatId, msg, { steps: [...(msg.steps ?? []), line] });
      } else if (ev.type === 'error') {
        failed = ev.data?.message;
      }
    }, r.ctrl.signal);

    const job = jobs.get(jobId);
    const end: Partial<ChatMsg> = { waiting: undefined, approve: undefined };
    if (!msg.content && job?.text) end.content = job.text;
    if (job?.note) end.steps = [...(msg.steps ?? []), job.note];
    if (r.ctrl.signal.aborted || job?.status === 'cancelled') end.status = 'stopped';
    else if (failed || job?.status !== 'done') { end.status = 'error'; end.error = failed ?? job?.error ?? `job ${job?.status}`; }
    else end.status = 'done';
    chats.patch(chatId, msg, end, true);
  }
}

/**
 * The chat as messages for a model, up to (not including) `until`.
 * With `image` (name → data: URL), the last MAX_SENT_IMAGES images go inline;
 * every image is also named in the text, so a model that can't see it knows it was there.
 */
export function toHistory(chat: Chat, until: ChatMsg, image?: (name: string) => string | undefined): ChatMessage[] {
  const end = chat.messages.indexOf(until);
  const msgs = end < 0 ? chat.messages : chat.messages.slice(0, end);
  const sendable = new Set(msgs.flatMap((m) => m.images ?? []).slice(-MAX_SENT_IMAGES));
  const out: ChatMessage[] = [];
  for (const m of msgs) {
    if (m.status === 'error' || (!m.content.trim() && !m.images?.length)) continue;
    if (m.handoff) continue; // the orchestrator's "handing over" note is not part of the conversation
    if (!m.images?.length) { out.push({ role: m.role, content: m.content }); continue; }
    const urls = image ? m.images.filter((n) => sendable.has(n)).map(image).filter((u): u is string => !!u) : [];
    const note = `[${m.images.length} image${m.images.length > 1 ? 's' : ''} attached${urls.length < m.images.length ? (urls.length ? `; ${urls.length} shown` : '; not shown here') : ''}]`;
    const text = m.content.trim() ? `${m.content}\n\n${note}` : note;
    out.push(urls.length
      ? { role: m.role, content: [{ type: 'text', text }, ...urls.map((url) => ({ type: 'image_url' as const, image_url: { url } }))] }
      : { role: m.role, content: text });
  }
  return out;
}
