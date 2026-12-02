/**
 * @file orchestrator.ts
 * @description The 'noxio' chat model: the orchestrator model plus tools, run
 * in a loop on the server. Any OpenAI-compatible client (the CLI, OpenCode, a
 * chat UI) can talk to it as model 'noxio'.
 *
 * The user's own commands are handled by code, never by the model, so a
 * model can't approve things on the user's behalf:
 *   /approve <job id>        OK a job that asked (e.g. switching the PC)
 *   /cancel <job id>
 *   /pc on|off|switch [os]   power action with the user's approval
 *   /jobs                    recent jobs
 */

import type { ChatMessage, ChatChunk, ChatCompletion } from '../providers/types';
import { ChunkAccumulator, ProviderError, chunk, contentText, newId } from '../providers/types';
import { AgentTool, AgentToolContext, builtinTools, statusSnapshot, toToolDefs } from './tools';

const RULES = [
  'Never switch or shut down the PC while the user is using it (user_active: yes or unknown). Ask first instead; the user confirms with /pc.',
  'When Claude is limited, do not call ask_claude unless the user wants to wait or gives a fallback. Tell the user when it resets.',
  'Long try-and-fail / brute-force work, bulk jobs and anything uncensored go to PC local models, not Claude.',
  'Uncensored jobs go to systems that allow them, never main.',
  'Destructive or ambiguous requests: ask the user first.',
  'Status below may be stale. Call get_status when the user asks about the current state.',
  'After sending a job, tell the user its id and that results appear in the job list (noxio jobs).',
  'Questions about current facts, news, prices or anything you are unsure of: web_search, read the best pages with read_page, then answer briefly and list the links you used. Never invent links. For long, deep research, send_job it to a PC model or ask_claude.',
];

function describeMachines(ctx: AgentToolContext): string {
  const lines = [`- laptop: this machine${ctx.config.description ? ` (${ctx.config.description})` : ''}. Model "${ctx.config.orchestrator.localJobModel ?? ctx.config.orchestrator.model}".`];
  for (const n of ctx.manager.nodes.values()) {
    const c = n.cfg;
    lines.push(`- ${c.id}: ${c.description ?? 'a Noxio node'}${c.defaultModel ? `. Default model "${c.defaultModel}"` : ''}${c.allowUncensored ? '. Uncensored allowed' : '. No uncensored models'}.`);
  }
  if (ctx.registry.get('claude')) lines.push('- Claude (via ask_claude): best for coding, architecture, careful review, anything customer-facing. Limited usage, so don\'t waste it on bulk or trivial work.');
  if (ctx.config.slots.some((s) => s.power)) lines.push('The PC runs exactly one OS at a time. Switching OS takes about 2 minutes. Jobs for another OS queue until the PC is free.');
  return lines.join('\n');
}

/**
 * The orchestrator's system prompt. With `handOff` (the chat page) Claude is
 * reached by handing the chat to it, so the prompt names hand_off instead of
 * ask_claude (otherwise the model keeps picking ask_claude's background job).
 */
export async function systemPrompt(ctx: AgentToolContext, handOff = false): Promise<string> {
  const st = await statusSnapshot(ctx);
  const rules = [...RULES, ...(ctx.config.orchestrator.rules ?? [])];
  const text = [
    "You are the user's orchestrator. You chat with the user (in their language: English, Hindi, Hinglish, …) and get work done by controlling the PC and sending jobs to models.",
    `Models you can send jobs to:\n${describeMachines(ctx)}`,
    `Rules:\n${rules.map((r) => `- ${r}`).join('\n')}`,
    `Current status:\n- PC: ${st.pc}\n- user_active: ${st.user_active}\n- Claude: ${st.claude}\n- jobs: ${st.jobs.running} running, ${st.jobs.queued + st.jobs.waiting} waiting, ${st.jobs.needsApproval} need your OK`,
  ].join('\n\n');
  if (!handOff) return text;
  return text
    .replace('get work done by controlling the PC and sending jobs to models', 'get work done by controlling the PC and handing the chat to bigger models')
    .replace('Models you can send jobs to:', 'Models you can hand the chat to (hand_off):')
    .replace(/^- After sending a job.*$/m, '')
    .replace(/via ask_claude/g, "via hand_off to 'claude'").replace(/call ask_claude/g, 'hand off to Claude').replace(/ask_claude/g, "hand_off to 'claude'")
    .replace(/send_job it to a PC model or /g, 'hand off to a PC model or ');
}

/** Handles the user's slash commands. Returns the reply, or null if it isn't one. */
export async function userCommand(text: string, ctx: AgentToolContext): Promise<string | null> {
  const m = text.trim().match(/^\/(\w+)\s*(.*)$/s);
  if (!m) return null;
  const [, cmd, rest] = m;
  const arg = rest.trim().split(/\s+/).filter(Boolean);
  try {
    switch (cmd) {
      case 'approve': {
        if (!arg[0]) return 'usage: /approve <job id>';
        const j = ctx.manager.approve(arg[0]);
        return `Approved ${j.id} (${j.title ?? j.model}). It runs as soon as the PC is free of Noxio jobs.`;
      }
      case 'cancel': {
        if (!arg[0]) return 'usage: /cancel <job id>';
        const j = ctx.manager.cancel(arg[0]);
        return `Cancelled ${j.id}.`;
      }
      case 'pc': {
        const slot = ctx.config.slots.find((s) => s.power)?.id;
        if (!slot) return 'No PC power control is configured.';
        const action = (arg[0] ?? 'status') as 'on' | 'off' | 'switch' | 'status';
        if (!['on', 'off', 'switch', 'status'].includes(action)) return 'usage: /pc on|off|switch [os] or /pc status';
        const r = await ctx.manager.powerAction(slot, action, arg[1], true);
        return r.message;
      }
      case 'jobs': {
        const jobs = ctx.manager.store.list({ limit: 10 });
        if (!jobs.length) return 'No jobs yet.';
        return jobs.map((j) => `${j.id}  ${j.status.padEnd(14)} ${(j.node === 'local' ? 'laptop' : j.node).padEnd(8)} ${j.title ?? j.model}${j.reason ? `  (${j.reason})` : ''}`).join('\n');
      }
      default:
        return null;
    }
  } catch (err) {
    return `Error: ${(err as Error).message}`;
  }
}

export interface AgentRunOptions {
  signal?: AbortSignal;
  onChunk?: (c: ChatChunk) => void;
  extraTools?: AgentTool[];
  /** Checked after each round of tool calls: true ends the turn there (e.g. after a hand-off). */
  stopAfterTools?: () => boolean;
  /** The caller offers a hand_off tool (the chat page): ask_claude is left out and the prompt points at hand_off. */
  handOff?: boolean;
  /** Built-in tools to leave out of this turn. */
  withoutTools?: string[];
  /** Calls to a tool that isn't offered run this one instead (e.g. send_job → hand_off on the chat page). */
  aliases?: Record<string, string>;
}

/** Runs one orchestrator turn: model → tools → model … until it answers in text. */
export async function runAgent(messages: ChatMessage[], ctx: AgentToolContext, opts: AgentRunOptions = {}): Promise<ChatCompletion> {
  const id = newId();
  const out = new ChunkAccumulator();
  const send = (c: ChatChunk) => { out.add(c); opts.onChunk?.(c); };
  send(chunk(id, 'noxio', { role: 'assistant' }));

  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  const cmdReply = lastUser ? await userCommand(contentText(lastUser.content), ctx) : null;
  if (cmdReply !== null) {
    send(chunk(id, 'noxio', { content: cmdReply }));
    send(chunk(id, 'noxio', {}, 'stop'));
    return out.result({ provider: 'noxio' });
  }

  const resolved = await ctx.registry.resolve(ctx.config.orchestrator.model);
  if (resolved.kind !== 'local') throw new ProviderError(`orchestrator model '${ctx.config.orchestrator.model}' must be on this machine`, 500);
  const tools = [...builtinTools(ctx).filter((t) => !(opts.handOff && t.name === 'ask_claude') && !opts.withoutTools?.includes(t.name)), ...(opts.extraTools ?? [])];
  const defs = toToolDefs(tools);

  // Client system messages are kept, after ours.
  const convo: ChatMessage[] = [{ role: 'system', content: await systemPrompt(ctx, opts.handOff) }, ...messages];
  const rounds = ctx.config.orchestrator.maxToolRounds;
  for (let round = 0; round <= rounds; round++) {
    const res = await resolved.provider.chat(
      { model: resolved.model, messages: convo, tools: round < rounds ? defs : undefined, temperature: 0.6 },
      {
        signal: opts.signal,
        onChunk: (c) => {
          const d = c.choices?.[0]?.delta;
          if (d?.content) send(chunk(id, 'noxio', { content: d.content }));
        },
      },
    );
    const msg = res.choices[0].message;
    const calls = msg.tool_calls ?? [];
    if (!calls.length) {
      send(chunk(id, 'noxio', {}, 'stop', res.usage));
      return out.result({ provider: 'noxio' });
    }
    convo.push({ role: 'assistant', content: msg.content ?? '', tool_calls: calls });
    for (const call of calls) {
      const alias = opts.aliases?.[call.function.name];
      const tool = tools.find((t) => t.name === call.function.name) ?? (alias ? tools.find((t) => t.name === alias) : undefined);
      let args: Record<string, unknown> = {};
      try { args = call.function.arguments ? JSON.parse(call.function.arguments) : {}; } catch { /* model sent bad JSON */ }
      let result: unknown;
      if (!tool) result = { error: `no tool '${call.function.name}'. Available: ${tools.map((t) => t.name).join(', ')}` };
      else {
        try { result = await tool.run(args, ctx); } catch (err) { result = { error: (err as Error).message }; }
      }
      const shown = JSON.stringify(result);
      // Tool activity goes out as reasoning, so clients can show it without it becoming part of the answer.
      send(chunk(id, 'noxio', { reasoning: `→ ${call.function.name}(${JSON.stringify(args)}) = ${shown.length > 300 ? `${shown.slice(0, 300)}…` : shown}\n` }));
      convo.push({ role: 'tool', tool_call_id: call.id, name: call.function.name, content: shown });
    }
    if (opts.stopAfterTools?.()) {
      send(chunk(id, 'noxio', {}, 'stop'));
      return out.result({ provider: 'noxio' });
    }
  }
  send(chunk(id, 'noxio', { content: '(stopped: too many tool steps in one turn)' }, 'stop'));
  return out.result({ provider: 'noxio' });
}
