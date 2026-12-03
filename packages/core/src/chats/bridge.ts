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
 * Claude on the chat page: when `claudeAgent` is configured, a chat that is with
 * Claude runs Claude Code as a full agent in that folder (one Claude Code session
 * per chat). Edits and commands show Approve/Deny in the chat and wait.
 *
 * Images: a user message can carry images (kept by the chat store). The laptop
 * model can't see them, so a message with images that would go to the
 * orchestrator goes straight to the vision model (the PC's default) instead.
 * Models get the most recent images inline; older ones are named, not re-sent.
 */

import { randomUUID } from 'crypto';
import { imageType, type Chat, type ChatMsg, type ChatStore } from './store';
import { runClaudeAgent, type AgentImage } from './claude-agent';
import { unverifiedFacts, groundingNudge, unverifiedNote } from './grounding';
import { webTools } from '../agent/web-tools';
import { toToolDefs } from '../agent/tools';
import { needsOk, systemToolDefs } from '../tools/system-tools';
import { autoDecide, type PendingAction } from './auto-approve';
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
  /** Directions from Claude for a stuck local model (ask_claude): system prompt + input → advice text. */
  advise?: (system: string, input: string) => Promise<string>;
  /** Auto mode's reviewer: sends a system prompt + input to a small Claude model, returns its text. */
  judge?: (system: string, input: string) => Promise<string>;
  /** Claude as a full agent on the chat page; undefined = chat-page Claude only talks (as a job). */
  claudeAgent?: () => ClaudeAgentConfig | undefined;
  /** The model that answers messages with images when the orchestrator would ('model@node'). */
  visionTarget?: () => string | undefined;
  log: (m: string) => void;
}

/**
 * The system prompt for a model the chat was handed to. These turns have no tools,
 * so the model must not promise actions (it used to say "let me fix that" and stop).
 */
export function handedOffPrompt(model: string): string {
  const at = model.lastIndexOf('@');
  const where = model === 'claude' || model.startsWith('claude/') ? 'Claude, reached through the hub'
    : at > 0 ? `running on the PC system '${model.slice(at + 1)}'` : 'running on the laptop (the hub)';
  return [
    `You are ${model}, ${where}, in the user's Noxio setup. Earlier assistant replies in this chat may come from other models; answer the user's last message.`,
    'In this chat you can only talk: you have no tools, so you cannot run commands, read or change files or settings (not even on the machine you run on), or check anything yourself. Never say you will do, check or fix something.',
    'The Noxio assistant (@noxio) has tools for: switching the PC between main, xwin and xubuntu, turning it on or off, downloads, status and jobs. When the user asks for one of those, do not explain how to do it by hand; reply only that it needs the assistant and give the exact message to send, for example: Send "@noxio switch the PC to xubuntu".',
    "Anything else, including Noxio's own settings (the hub config ~/.config/noxio/config.json on the laptop, e.g. its allowedClients list), nobody in this chat can change: explain what is wrong and give exact steps the user can follow themselves.",
  ].join('\n');
}

export interface ClaudeAgentConfig {
  command: string;
  commandArgs?: string[];
  cwd: string;
  model?: string;
  timeoutMs: number;
  approvalTimeoutMs: number;
}

/** Added to Claude Code's own system prompt when it answers on the chat page. */
export const CLAUDE_CHAT_PROMPT = [
  'The user is talking to you through the Noxio chat page (often on their phone), not a terminal.',
  'Reading and searching run without asking. Every edit or command shows them an Approve / Deny button and waits, so group related changes and say in a few words what each one is for.',
  "Keep replies short and easy to read on a phone. If something is denied, don't retry it; ask what they want instead.",
].join('\n');

/** ask_claude calls allowed in one tool turn. */
export const MAX_ASK_CLAUDE = 2;

export const ADVISOR_PROMPT = [
  "You advise a smaller local AI model that is doing a task on the user's PC through tools and got stuck.",
  'Its tools: run_command (a shell command; the user approves it), read_file, list_dir, write_file, edit_file, web_search, read_page. It cannot reach the user\'s laptop.',
  'Reply with short, concrete next steps it can follow with those tools: exact commands or paths where you can. If the task is not possible or needs the user, say so plainly. No preamble.',
].join('\n');

/** The ask_claude tool definition for PC tool turns. */
const ASK_CLAUDE_DEF = {
  type: 'function' as const,
  function: {
    name: 'ask_claude',
    description: `Ask Claude (a stronger model) for directions when you are stuck: after two failed tries, or when you are not sure how to do something. Say what you are trying to do, what you tried and what went wrong. At most ${MAX_ASK_CLAUDE} times per message.`,
    parameters: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] },
  },
};

/** Model rounds in one tool turn before it stops and reports. */
export const MAX_TOOL_ROUNDS = 60;

/** Asked of the model when it runs out of rounds, so "continue" starts from its findings instead of from scratch. */
export const HANDOFF_PROMPT = `You have used all ${MAX_TOOL_ROUNDS} tool rounds for this message. Do not call any tools. Write a short handoff for yourself to continue from: what you found (exact paths, versions, facts), what is done, what failed, and the next 3 steps. Plain list, no preamble.`;

/** Times Claude may let a PC model go on past the round limit in one message, before the user has to say "continue". */
export const MAX_AUTO_CONTINUE = 3;

export const SUPERVISOR_PROMPT = [
  "You supervise a smaller local AI model doing a task on the user's PC with tools. It ran out of tool rounds for this message.",
  'Decide whether it should keep going by itself. Start your reply with CONTINUE or STOP, then one or two short sentences.',
  'CONTINUE only if it is making real progress toward the user\'s goal; add concrete directions for the next steps (exact commands or paths where you can).',
  'STOP if it is going in circles, repeating the same exploration, blocked on something only the user can do, or if the task is harmful, illegal or not something you would help with; say why.',
].join('\n');

/** Steps of an earlier reply passed back to the model, newest last. */
const HISTORY_STEPS = 40;

/** The system prompt for a PC model that has tools on its own system. */
export function toolChatPrompt(model: string, node: string, info?: Record<string, string>, description?: string): string {
  const where = info ? `${info.os} (${info.shell}), work folder ${info.workDir}, user ${info.user}` : 'details unknown until the first tool call';
  return [
    `You are ${model}, running on the PC system '${node}'${description ? ` (${description})` : ''}, in the user's Noxio setup. Earlier assistant replies in this chat may come from other models; answer the user's last message.`,
    `You have tools that act on '${node}' only (${where}): run_command, read_file, list_dir, write_file, edit_file, browser (a real browser: open pages, click, type, screenshots you can see). Plus web_search and read_page for the internet, and ask_claude for directions when you are stuck (after two failed tries, or when unsure how). You cannot reach the user's laptop or its files.`,
    'Use the tools to actually do what the user asks, then report what you did and what came out.',
    'list_dir, read_file, web_search, read_page and browser open/scroll/back/screenshot run straight away; run_command, write_file, edit_file and browser click/type wait for the user to tap Approve. So look around with list_dir and read_file, and use run_command only when you need a real command (sizes of whole folders, running programs, installs). If the user denies something, do not retry it; ask what they want instead.',
    'Only the Noxio assistant can switch the PC between systems, turn it on or off, or start downloads: for those, tell the user to send a new message starting with @noxio.',
    "Specific details (email addresses, phone numbers, links, social handles, prices, names of people) must come from something you read for this message, from the user, or from earlier in this chat. If you have not read them, say you haven't checked and offer to look (for example read the site's Contact page); never fill them in from memory or by guessing.",
  ].join('\n');
}

/** A tool call as one line for the steps list. */
function toolLine(name: string, a: Record<string, any>): string {
  const s = (v: unknown, n = 120) => { const t = String(v ?? ''); return t.length > n ? `${t.slice(0, n)}…` : t; };
  switch (name) {
    case 'run_command': return `$ ${s(a.command, 160)}`;
    case 'read_file': return `read ${s(a.path)}`;
    case 'list_dir': return `list ${s(a.path || '.')}`;
    case 'write_file': return `write ${s(a.path)}`;
    case 'edit_file': return `edit ${s(a.path)}`;
    case 'web_search': return `web search "${s(a.query, 80)}"`;
    case 'read_page': return `read page ${s(a.url)}`;
    case 'ask_claude': return `asked Claude: ${s(a.question, 160)}`;
    case 'browser': return `browser ${a.action}${a.url ? ` ${s(a.url)}` : ''}${a.n ? ` [${a.n}]${a.label ? ` "${s(a.label, 60)}"` : ''}` : ''}${a.text ? ` "${s(a.text, 60)}"` : ''}`;
    default: return `${name} ${s(JSON.stringify(a))}`;
  }
}

/** What the user is asked to approve. */
function toolApproval(name: string, a: Record<string, any>, node: string): { title: string; detail: string } {
  const s = (v: unknown, n: number) => { const t = String(v ?? ''); return t.length > n ? `${t.slice(0, n)}…` : t; };
  if (name === 'run_command') return { title: `Run a command on ${node}${a.cwd ? ` (in ${s(a.cwd, 60)})` : ''}`, detail: s(a.command, 1200) };
  if (name === 'write_file') return { title: `Write ${s(a.path, 100)} on ${node}`, detail: s(a.content, 800) };
  if (name === 'edit_file') return { title: `Edit ${s(a.path, 100)} on ${node}`, detail: `- ${s(a.old_text, 500)}\n+ ${s(a.new_text, 500)}` };
  if (name === 'browser') {
    const what = a.label ? `"${s(a.label, 80)}"` : `element [${a.n}]`;
    return a.action === 'type'
      ? { title: `Type into ${what} in the browser on ${node}${a.submit ? ' and submit' : ''}`, detail: s(a.text, 500) }
      : { title: `Click ${what} in the browser on ${node}`, detail: `element [${a.n}] on the page it has open` };
  }
  return { title: `${name} on ${node}`, detail: s(JSON.stringify(a), 800) };
}

/** How many of a chat's most recent images go to a model with each turn. */
export const MAX_SENT_IMAGES = 4;

export class HttpishError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

interface Running {
  ctrl: AbortController;
  job?: string;
  /** Claude's edit/command waiting for the user's OK. */
  perm?: { id: string; resolve: (allow: boolean) => void };
}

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
    // Small models fill `model` with a machine name (hand_off {to:'laptop', model:'laptop'}): treat that as "its default".
    if (model && (model === name || model === 'noxio' || model === 'claude' || nodeIds(ctx).includes(model))) model = undefined;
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
    r.perm?.resolve(false);
    if (r.job) { try { this.d.manager.cancel(r.job); } catch { /* already gone */ } }
    return true;
  }

  /** The user's answer to Claude's edit/command request. False when nothing with that id is waiting. */
  answerPermission(chatId: string, id: string, allow: boolean): boolean {
    const r = this.running.get(chatId);
    if (!r?.perm || r.perm.id !== id) return false;
    const p = r.perm;
    r.perm = undefined;
    p.resolve(allow);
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
          this.d.chats.patch(chat.id, msg, { status: 'error', error: 'interrupted: the hub restarted', waiting: undefined, approve: undefined, permission: undefined }, true);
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
      await this.replyAs(chat, target, r);
      return;
    }
    await this.replyAs(chat, chat.responder, r);
  }

  private replyAs(chat: Chat, target: string, r: Running): Promise<void> {
    if (target === 'claude' && this.d.claudeAgent?.()) return this.claudeTurn(chat, r);
    const at = target.lastIndexOf('@');
    const node = at > 0 ? target.slice(at + 1) : '';
    if (node && this.d.ctx('chat').manager.nodeConfig(node)?.tools) return this.toolTurn(chat, target, node, r);
    return this.modelTurn(chat, target, r);
  }

  /**
   * Gets the OK for an action: in Auto mode the allowlist / denylist / Claude judge may approve it
   * (logged in the steps); otherwise, or when it says "ask", the user decides.
   */
  private async approve(chat: Chat, msg: ChatMsg, r: Running, req: { id: string; title: string; detail: string }, action: PendingAction): Promise<boolean> {
    let reason: string | undefined;
    if (chat.auto) {
      const judge = this.d.judge ?? (() => Promise.reject(new Error('no reviewer configured')));
      this.d.chats.patch(chat.id, msg, { waiting: 'checking (Auto)…' });
      const d = await autoDecide(action, judge);
      if (r.ctrl.signal.aborted) return false;
      if (d.verdict === 'allow') {
        const how = d.by === 'allowlist' ? 'read-only' : `Claude: ${d.reason}`;
        this.d.chats.patch(chat.id, msg, { waiting: undefined, steps: [...(msg.steps ?? []), `✓ auto-approved (${how}): ${req.title}`] }, true);
        return true;
      }
      reason = `Auto mode asks you: ${d.reason}`;
    }
    return this.askUser(chat.id, msg, r, { ...req, ...(reason ? { reason } : {}) });
  }

  /** Shows an Approve / Deny request on the message and waits for the answer (or Stop). */
  private askUser(chatId: string, msg: ChatMsg, r: Running, req: { id: string; title: string; detail: string; reason?: string }): Promise<boolean> {
    const { chats } = this.d;
    return new Promise<boolean>((resolve) => {
      r.perm = { id: req.id, resolve };
      chats.patch(chatId, msg, { permission: req, waiting: 'waiting for your OK' }, true);
    }).then((ok) => {
      chats.patch(chatId, msg, { permission: undefined, waiting: undefined, steps: [...(msg.steps ?? []), `${ok ? '✓ approved' : '✗ denied'}: ${req.title}`] }, true);
      return ok;
    });
  }

  /**
   * A PC model with tools on its own system: each model round is an interactive job (so the PC
   * wakes or switches as usual); tool calls run on the node, web tools here, and commands or
   * file changes wait for the user's Approve.
   */
  private async toolTurn(chat: Chat, model: string, node: string, r: Running): Promise<void> {
    const { chats, jobs } = this.d;
    const ctx = this.d.ctx(`chat:${chat.id}`);
    const client = ctx.manager.nodes.get(node);
    const msg = chats.add(chat.id, { role: 'assistant', content: '', by: model, status: 'streaming', steps: [], waiting: 'sending…' });
    if (!client) { chats.patch(chat.id, msg, { status: 'error', error: `no node '${node}'`, waiting: undefined }, true); return; }
    const web = webTools();
    let info: { info: Record<string, string>; tools: any[] } | undefined;
    try { info = await client.toolInfo(); } catch { /* PC off or switching: the first round wakes it */ }
    const defs = [
      ...(info?.tools ?? systemToolDefs({ workDir: 'the work folder' }, 'the system shell (PowerShell on Windows, bash on Linux)')),
      ...toToolDefs(web),
      ...(this.d.advise ? [ASK_CLAUDE_DEF] : []),
    ];
    let asked = 0;
    const messages: ChatMessage[] = [
      { role: 'system', content: toolChatPrompt(model, node, info?.info, ctx.manager.nodeConfig(node)?.description) },
      ...toHistory(chat, msg, (n) => chats.imageDataUrl(n)),
    ];
    const end = (fields: Partial<ChatMsg>) => chats.patch(chat.id, msg, { waiting: undefined, permission: undefined, ...fields }, true);
    // Actions the user denied in this turn: the same call again is denied without asking twice.
    const denied = new Set<string>();
    // What the tools returned this turn: the sources the final reply's details are checked against.
    const read: string[] = [];
    let nudged = false;

    for (let batch = 0; ; batch++) {
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      if (r.ctrl.signal.aborted) { end({ status: 'stopped' }); return; }
      let jobId: string;
      try {
        const job = await this.d.manager.submit({
          model, messages: [...messages], request: { model, messages: [...messages], tools: defs as any, stream: true } as any,
          background: false, origin: `chat:${chat.id}`, title: `chat: ${chat.title.slice(0, 50)}`,
        });
        jobId = job.id;
      } catch (err) { end({ status: 'error', error: (err as Error).message }); return; }
      r.job = jobId;
      chats.patch(chat.id, msg, { job: jobId }, true);
      const failed = await this.follow(chat.id, msg, jobId, r, false);
      r.job = undefined;
      const job = jobs.get(jobId);
      if (r.ctrl.signal.aborted || job?.status === 'cancelled') { end({ status: 'stopped' }); return; }
      if (failed || job?.status !== 'done') { end({ status: 'error', error: failed ?? job?.error ?? `job ${job?.status}` }); return; }
      const reply = job.completion?.choices?.[0]?.message;
      const calls = reply?.tool_calls ?? [];
      if (!calls.length) {
        if (!msg.content && job.text) chats.patch(chat.id, msg, { content: job.text });
        const facts = unverifiedFacts(msg.content, [...read, ...chatSources(chats.get(chat.id) ?? chat, msg)], [...ctx.manager.nodes.keys()]);
        if (facts.length && !nudged && round < MAX_TOOL_ROUNDS - 1) {
          // One chance to check or drop details it never read; the draft is replaced by the new reply.
          nudged = true;
          messages.push({ role: 'assistant', content: reply?.content || job.text || msg.content });
          messages.push({ role: 'user', content: groundingNudge(facts) });
          chats.patch(chat.id, msg, { content: '', steps: [...(msg.steps ?? []), `⚠ checking details it hadn't read: ${facts.map((f) => f.text).join(', ')}`], waiting: 'checking details…' }, true);
          continue;
        }
        if (facts.length) {
          chats.append(chat.id, msg, unverifiedNote(facts));
          chats.patch(chat.id, msg, { unverified: facts.map((f) => f.text) });
        }
        end({ status: 'done' });
        return;
      }
      if (!info) { try { info = await client.toolInfo(); } catch { /* still not up: tool calls will say so */ } }
      messages.push({ role: 'assistant', content: reply?.content ?? '', tool_calls: calls });
      for (const call of calls) {
        const name = call.function?.name ?? '';
        let args: Record<string, any> = {};
        try { args = call.function?.arguments ? JSON.parse(call.function.arguments) : {}; } catch { /* bad JSON: run with none */ }
        chats.patch(chat.id, msg, { steps: [...(msg.steps ?? []), toolLine(name, args)], waiting: 'working…' });
        let result: unknown;
        const w = web.find((t) => t.name === name);
        const key = `${name}:${JSON.stringify(args)}`;
        if (w) result = await w.run(args, ctx).catch((err) => ({ error: (err as Error).message }));
        else if (name === 'ask_claude' && this.d.advise) {
          if (++asked > MAX_ASK_CLAUDE) result = { error: `You already asked Claude ${MAX_ASK_CLAUDE} times for this message. Report to the user what you tried and where you are stuck.` };
          else {
            chats.patch(chat.id, msg, { waiting: 'asking Claude…' });
            const lastUser = [...chat.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
            const input = [
              `Machine: ${info ? `${info.info.os} (${info.info.shell}), work folder ${info.info.workDir}` : node}`,
              `The user asked: ${lastUser.slice(0, 1500)}`,
              `Steps so far:\n${(msg.steps ?? []).slice(-12).join('\n') || '(none)'}`,
              `The model asks: ${String(args.question ?? '').slice(0, 2000)}`,
            ].join('\n\n');
            result = await this.d.advise(ADVISOR_PROMPT, input)
              .then((advice) => {
                chats.patch(chat.id, msg, { steps: [...(msg.steps ?? []), `💬 Claude: ${advice.replace(/\s+/g, ' ').slice(0, 300)}`] });
                return { advice };
              })
              .catch((err) => ({ error: `Claude is not available right now (${(err as Error).message}). Carry on without it or ask the user.` }));
          }
        } else if (needsOk(name, args) && denied.has(key)) {
          chats.patch(chat.id, msg, { steps: [...(msg.steps ?? []), '✗ denied again (asked already)'] });
          result = { error: 'The user already denied exactly this. Stop trying it; tell them what you would need and ask what they want instead.' };
        } else if (needsOk(name, args) && !(await this.approve(chat, msg, r, { id: call.id, ...toolApproval(name, args, node) }, {
          kind: name === 'run_command' ? 'command' : name === 'write_file' ? 'write' : name === 'edit_file' ? 'edit' : 'other',
          target: name === 'browser' ? `browser ${args.action} ${args.label ?? `element [${args.n}]`}${args.text ? ` typing "${String(args.text).slice(0, 200)}"${args.submit ? ' and submitting' : ''}` : ''}` : String(name === 'run_command' ? args.command ?? '' : args.path ?? ''),
          content: name === 'write_file' ? String(args.content ?? '') : name === 'edit_file' ? `- ${args.old_text ?? ''}\n+ ${args.new_text ?? ''}` : undefined,
          os: info?.info.os ?? 'unknown', workDir: info?.info.workDir ?? '(unknown)', tool: name,
        }))) {
          denied.add(key);
          result = { error: 'The user denied this. Do not retry it; ask them what they want instead.' };
        } else {
          if (r.ctrl.signal.aborted) { end({ status: 'stopped' }); return; }
          result = await client.runTool(name, args, r.ctrl.signal).then((x: any) => x?.result ?? x).catch((err) => ({ error: (err as Error).message }));
        }
        if (r.ctrl.signal.aborted) { end({ status: 'stopped' }); return; }
        // A screenshot: shown in the chat, and given to the model as an image right after the tool result.
        let shot: string | undefined;
        if (result && typeof result === 'object' && typeof (result as any).image === 'string') {
          shot = (result as any).image;
          result = { ...(result as any), image: '(screenshot taken: you see it in the next message)' };
          const saved = chats.saveImageData(shot!, 'screenshot');
          if (saved) chats.patch(chat.id, msg, { images: [...(msg.images ?? []), saved] }, true);
        }
        const text = JSON.stringify(result);
        // Only what the tools returned counts as read: a URL the model itself chose (maybe guessed) is not evidence.
        read.push(text);
        messages.push({ role: 'tool', tool_call_id: call.id, name, content: text.length > 30_000 ? `${text.slice(0, 30_000)}…(cut)` : text });
        if (shot) messages.push({ role: 'user', content: [{ type: 'text', text: '(the browser screenshot you asked for)' }, { type: 'image_url', image_url: { url: shot } }] });
      }
      // The next round's text starts a new paragraph instead of running on.
      if (msg.content && !msg.content.endsWith('\n')) chats.append(chat.id, msg, '\n\n');
      chats.patch(chat.id, msg, { waiting: 'thinking…' });
    }
    // Out of rounds: one last round without tools for a handoff, kept in the reply so "continue" builds on it.
    chats.append(chat.id, msg, `\n\n**Progress so far** (step limit reached):\n\n`);
    messages.push({ role: 'user', content: HANDOFF_PROMPT });
    let handoff = '';
    try {
      const job = await this.d.manager.submit({
        model, messages: [...messages], request: { model, messages: [...messages], stream: true } as any,
        background: false, origin: `chat:${chat.id}`, title: `chat: ${chat.title.slice(0, 50)} (handoff)`,
      });
      r.job = job.id;
      await this.follow(chat.id, msg, job.id, r, false);
      r.job = undefined;
      handoff = jobs.get(job.id)?.text ?? '';
    } catch { /* no handoff: the steps list still goes along */ }
    if (r.ctrl.signal.aborted) { end({ status: 'stopped' }); return; }

    // Claude decides whether it goes on by itself (up to MAX_AUTO_CONTINUE times), instead of the user saying "continue".
    const check = batch < MAX_AUTO_CONTINUE && this.d.advise ? await this.checkIn(chat, msg, r, handoff) : undefined;
    if (r.ctrl.signal.aborted) { end({ status: 'stopped' }); return; }
    if (check?.go) {
      messages.push({ role: 'assistant', content: handoff || '(no handoff written)' });
      messages.push({ role: 'user', content: `Continue the task. Directions from Claude: ${check.advice}` });
      chats.append(chat.id, msg, `\n\n**Claude: continue** — ${check.advice}\n\n`);
      chats.patch(chat.id, msg, { steps: [...(msg.steps ?? []), `▶ Claude: continue (${batch + 2}/${MAX_AUTO_CONTINUE + 1})`], waiting: 'thinking…' }, true);
      continue;
    }
    if (check) chats.append(chat.id, msg, `\n\n**Claude: stop** — ${check.advice}`);
    chats.append(chat.id, msg, `\n\n(Stopped after ${(batch + 1) * MAX_TOOL_ROUNDS} tool rounds. Say "continue" to go on from here.)`);
    end({ status: 'done' });
    return;
    }
  }

  /** Asks Claude whether a PC model that ran out of rounds should go on. Errors mean stop. */
  private async checkIn(chat: Chat, msg: ChatMsg, r: Running, handoff: string): Promise<{ go: boolean; advice: string }> {
    this.d.chats.patch(chat.id, msg, { waiting: 'asking Claude whether to continue…' });
    const lastUser = [...chat.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    const input = [
      `The user asked: ${lastUser.slice(0, 1500)}`,
      `The model's progress note:\n${handoff.slice(0, 4000) || '(none)'}`,
      `Its last steps:\n${(msg.steps ?? []).slice(-30).join('\n') || '(none)'}`,
    ].join('\n\n');
    try {
      const out = (await this.d.advise!(SUPERVISOR_PROMPT, input)).trim();
      if (r.ctrl.signal.aborted) return { go: false, advice: 'stopped' };
      const go = /^\W*continue\b/i.test(out);
      const advice = out.replace(/^\W*(continue|stop)\b[:\s-]*/i, '').trim() || (go ? 'carry on' : 'no reason given');
      this.d.chats.patch(chat.id, msg, { steps: [...(msg.steps ?? []), `💬 Claude (check-in): ${out.replace(/\s+/g, ' ').slice(0, 300)}`] });
      return { go, advice };
    } catch (err) {
      return { go: false, advice: `could not reach Claude (${(err as Error).message})` };
    }
  }

  /** Claude as a full agent: this chat's Claude Code session gets the user's message (and what it missed). */
  private async claudeTurn(chat: Chat, r: Running): Promise<void> {
    const cfg = this.d.claudeAgent!()!;
    const { chats } = this.d;
    const msg = chats.add(chat.id, { role: 'assistant', content: '', by: 'claude', status: 'streaming', steps: [], waiting: 'starting Claude…' });
    const before = chat.messages.slice(0, chat.messages.indexOf(msg));
    const lastUser = [...before].reverse().find((m) => m.role === 'user');
    const resume = !!chat.claudeSession;
    const sessionId = chat.claudeSession ?? randomUUID();

    // Messages the session hasn't seen (all of them on the first turn), as plain text before the new one.
    const missed = toHistory({ ...chat, messages: before.slice(resume ? chat.claudeSeen ?? 0 : 0) }, lastUser ?? msg)
      .map((m) => `${m.role === 'user' ? 'User' : 'Assistant (another model)'}: ${typeof m.content === 'string' ? m.content : ''}`);
    const ask = lastUser?.content.trim() || (lastUser?.images?.length ? 'What do you see in the attached image?' : '');
    const prompt = missed.length
      ? `${resume ? 'Meanwhile in this chat, other models answered:' : 'Earlier in this Noxio chat:'}\n\n${missed.join('\n\n')}\n\n---\n\n${ask}`
      : ask;
    const images: AgentImage[] = [];
    for (const n of lastUser?.images ?? []) {
      const url = chats.imageDataUrl(n);
      if (url) images.push({ mediaType: imageType(n)!, data: url.slice(url.indexOf(',') + 1) });
    }

    const read: string[] = [];
    const out = await runClaudeAgent({
      command: cfg.command, commandArgs: cfg.commandArgs, cwd: cfg.cwd, model: cfg.model,
      sessionId, resume, prompt, images, appendSystemPrompt: CLAUDE_CHAT_PROMPT,
      signal: r.ctrl.signal, timeoutMs: cfg.timeoutMs, approvalTimeoutMs: cfg.approvalTimeoutMs,
      onText: (t) => {
        if (msg.waiting) chats.patch(chat.id, msg, { waiting: undefined });
        chats.append(chat.id, msg, t);
      },
      onStep: (line) => chats.patch(chat.id, msg, { steps: [...(msg.steps ?? []), line], waiting: msg.content ? undefined : 'working…' }),
      onToolResult: (t) => read.push(t),
      askApproval: (a) => this.approve(chat, msg, r, { id: a.id, title: a.title, detail: a.detail }, {
        kind: a.tool === 'Bash' ? 'command' : a.tool === 'Write' ? 'write' : /^(Edit|MultiEdit|NotebookEdit)$/.test(a.tool) ? 'edit' : 'other',
        target: String(a.tool === 'Bash' ? a.input.command ?? '' : a.input.file_path ?? a.input.notebook_path ?? JSON.stringify(a.input)),
        content: a.tool === 'Write' ? String(a.input.content ?? '') : a.tool === 'Bash' ? undefined : a.detail,
        os: process.platform === 'win32' ? 'windows' : 'linux', workDir: cfg.cwd, tool: a.tool,
      }),
    });

    // Keep the session once Claude has answered in it; a first turn that never started leaves none behind.
    if (out.text || !out.error || resume) chats.setChat(chat.id, { claudeSession: sessionId, claudeSeen: chat.messages.indexOf(msg) + 1 }, true);
    const stopped = out.error === 'stopped' || r.ctrl.signal.aborted;
    // Claude's details are checked against what its tools returned and the chat; no rewrite, just the warning.
    const facts = out.error ? [] : unverifiedFacts(msg.content, [...read, ...chatSources(chats.get(chat.id) ?? chat, msg)], [...this.d.ctx('chat').manager.nodes.keys()]);
    if (facts.length) { chats.append(chat.id, msg, unverifiedNote(facts)); chats.patch(chat.id, msg, { unverified: facts.map((f) => f.text) }); }
    chats.patch(chat.id, msg, {
      waiting: undefined, permission: undefined,
      ...(stopped ? { status: 'stopped' } : out.error ? { status: 'error', error: out.error } : { status: 'done' }),
    }, true);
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
    const toolNodes = [...ctx.manager.nodes.keys()].filter((n) => ctx.manager.nodeConfig(n)?.tools);
    const rules = BRIDGE_RULES + (toolNodes.length
      ? `\n- Looking at or changing files, folders or drives on the PC (e.g. the LAB drive): hand off to ${toolNodes.map((n) => `'${n}'`).join(' or ')}, the only models that can run commands there. A hand-off to 'laptop' can only talk, it can't check anything.`
      : '');
    const history: ChatMessage[] = [{ role: 'system', content: rules }, ...toHistory(chat, msg)];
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
    const { chats, jobs } = this.d;
    const msg = chats.add(chat.id, { role: 'assistant', content: '', by: model, status: 'streaming', waiting: 'sending…' });
    const base: ChatMessage[] = [
      { role: 'system', content: handedOffPrompt(model) },
      ...toHistory(chat, msg, (n) => chats.imageDataUrl(n)),
    ];
    let messages = base;
    const end = (fields: Partial<ChatMsg>) => chats.patch(chat.id, msg, { waiting: undefined, approve: undefined, ...fields }, true);
    // Two tries at most: the reply, and (if it has details nothing in the chat backs up) one rewrite.
    for (let attempt = 0; attempt < 2; attempt++) {
      let jobId: string;
      try {
        const job = await this.d.manager.submit({ model, messages, background: false, origin: `chat:${chat.id}`, title: `chat: ${chat.title.slice(0, 50)}` });
        jobId = job.id;
      } catch (err) { end({ status: 'error', error: (err as Error).message }); return; }
      r.job = jobId;
      chats.patch(chat.id, msg, { job: jobId }, true);
      if (r.ctrl.signal.aborted) { this.stop(chat.id); }
      const failed = await this.follow(chat.id, msg, jobId, r, false);
      r.job = undefined;
      const job = jobs.get(jobId);
      if (job?.note) chats.patch(chat.id, msg, { steps: [...(msg.steps ?? []), job.note] });
      if (r.ctrl.signal.aborted || job?.status === 'cancelled') { end({ status: 'stopped' }); return; }
      if (failed || job?.status !== 'done') { end({ status: 'error', error: failed ?? job?.error ?? `job ${job?.status}` }); return; }
      if (!msg.content && job.text) chats.patch(chat.id, msg, { content: job.text });
      const facts = unverifiedFacts(msg.content, chatSources(chats.get(chat.id) ?? chat, msg), [...this.d.ctx('chat').manager.nodes.keys()]);
      if (!facts.length) { end({ status: 'done' }); return; }
      if (attempt === 0) {
        messages = [...base, { role: 'assistant', content: msg.content }, { role: 'user', content: groundingNudge(facts, false) }];
        chats.patch(chat.id, msg, { content: '', steps: [...(msg.steps ?? []), `⚠ rewriting without details nothing backs up: ${facts.map((f) => f.text).join(', ')}`], waiting: 'checking details…' }, true);
        continue;
      }
      chats.append(chat.id, msg, unverifiedNote(facts));
      end({ status: 'done', unverified: facts.map((f) => f.text) });
      return;
    }
  }

  /**
   * Streams a job's events into a message until the job finishes or the user stops it.
   * With `final` false (a tool round) the message stays open and the job's error is returned.
   */
  private async follow(chatId: string, msg: ChatMsg, jobId: string, r: Running, final = true): Promise<string | undefined> {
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

    if (!final) { chats.patch(chatId, msg, { approve: undefined }); return failed; }
    const job = jobs.get(jobId);
    const end: Partial<ChatMsg> = { waiting: undefined, approve: undefined };
    if (!msg.content && job?.text) end.content = job.text;
    if (job?.note) end.steps = [...(msg.steps ?? []), job.note];
    if (r.ctrl.signal.aborted || job?.status === 'cancelled') end.status = 'stopped';
    else if (failed || job?.status !== 'done') { end.status = 'error'; end.error = failed ?? job?.error ?? `job ${job?.status}`; }
    else end.status = 'done';
    chats.patch(chatId, msg, end, true);
    return failed;
  }
}

/**
 * What a reply's details may come from besides this turn's tools: the user's messages and
 * earlier replies (minus the details those were already flagged for).
 */
function chatSources(chat: Chat, msg: ChatMsg): string[] {
  return chat.messages.filter((m) => m.id !== msg.id).map((m) => {
    let t = m.content;
    for (const u of m.unverified ?? []) t = t.split(u).join(' ');
    return t;
  });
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
    // A tool reply's steps go along, so a follow-up ("continue") knows what was already looked at and run.
    const steps = m.role === 'assistant' && m.steps?.length
      ? `\n\n[Steps taken in this reply${m.steps.length > HISTORY_STEPS ? ` (last ${HISTORY_STEPS} of ${m.steps.length})` : ''}:\n${m.steps.slice(-HISTORY_STEPS).join('\n')}]`
      : '';
    if (!m.images?.length) { out.push({ role: m.role, content: m.content + steps }); continue; }
    const urls = image ? m.images.filter((n) => sendable.has(n)).map(image).filter((u): u is string => !!u) : [];
    const note = `[${m.images.length} image${m.images.length > 1 ? 's' : ''} attached${urls.length < m.images.length ? (urls.length ? `; ${urls.length} shown` : '; not shown here') : ''}]`;
    const text = m.content.trim() ? `${m.content}\n\n${note}` : note;
    out.push(urls.length
      ? { role: m.role, content: [{ type: 'text', text }, ...urls.map((url) => ({ type: 'image_url' as const, image_url: { url } }))] }
      : { role: m.role, content: text });
  }
  return out;
}
