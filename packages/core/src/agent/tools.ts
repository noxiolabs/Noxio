/**
 * @file tools.ts
 * @description The orchestrator's tools. Names and argument shapes match the
 * ones the orchestrator model was evaluated with (pc_power, send_job, ask_claude,
 * get_status), plus get_job / list_jobs, and web_search / read_page (web-tools.ts).
 *
 * The hard rules live here, in code, because even the best small model
 * sometimes ignores them:
 * - pc_power can't switch or shut down the PC while the user may be on it; it
 *   answers "ask the user first". Only the user's own `/pc` command overrides.
 * - ask_claude never calls Claude while it's limited: the job waits for the
 *   reset (or uses a local fallback, labelled).
 * - send_job refuses uncensored models on systems that don't allow them.
 */

import type { ToolDef } from '../providers/types';
import type { JobManager } from '../jobs/manager';
import type { NoxioConfig } from '../kernel/config';
import type { ProviderRegistry } from '../providers/registry';
import { webTools } from './web-tools';

export interface AgentToolContext {
  manager: JobManager;
  registry: ProviderRegistry;
  config: NoxioConfig;
  origin: string;
}

export interface AgentTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  run(args: Record<string, any>, ctx: AgentToolContext): Promise<unknown>;
}

export function toToolDefs(tools: AgentTool[]): ToolDef[] {
  return tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
}

const MODE_PROMPTS: Record<string, string> = {
  plan: 'Write a clear, step-by-step plan or guide. If a local model will follow it, include a machine-checkable pass/fail test.',
  code: 'Write the code asked for, complete and runnable, with a short note on how to test it.',
  review: 'Review the work critically: list concrete problems first, then what is fine.',
  chat: '',
};

/** 'laptop' is this machine; everything else is a node id. */
export function nodeIds(ctx: AgentToolContext): string[] {
  return ['laptop', ...ctx.manager.nodes.keys()];
}

function slotWithPower(ctx: AgentToolContext): string | undefined {
  return ctx.config.slots.find((s) => s.power)?.id;
}

async function summariseJob(ctx: AgentToolContext, id: string) {
  const j = ctx.manager.store.get(id);
  if (!j) return { error: `no job '${id}'` };
  return {
    id: j.id, status: j.status, reason: j.reason, model: j.model, node: j.node === 'local' ? 'laptop' : j.node,
    title: j.title, note: j.note, error: j.error,
    result: j.text ? (j.text.length > 1500 ? `${j.text.slice(0, 1500)}… [${j.text.length} chars; full text in the job]` : j.text) : undefined,
  };
}

export function builtinTools(ctx: AgentToolContext): AgentTool[] {
  const tools: AgentTool[] = [];
  const slot = slotWithPower(ctx);
  const systems = slot ? ctx.manager.slotNodes(slot).map((n) => n.id) : [];

  if (slot) {
    tools.push({
      name: 'pc_power',
      description: 'Turn the PC on into an OS, switch its OS, or shut it down. Refuses (and tells you to ask the user) when the user may be using the PC.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['on', 'off', 'switch'] },
          os: { type: 'string', enum: systems, description: 'required for on and switch' },
        },
        required: ['action'],
      },
      async run(args) {
        const action = String(args.action);
        if (!['on', 'off', 'switch'].includes(action)) return { ok: false, message: `unknown action '${action}'` };
        if ((action === 'switch' || action === 'on') && args.os && !systems.includes(args.os)) return { ok: false, message: `unknown os '${args.os}'` };
        if (action === 'switch' && !args.os) return { ok: false, message: 'switch needs an os' };
        const r = await ctx.manager.powerAction(slot, action as 'on' | 'off' | 'switch', args.os, false);
        return r.needsApproval
          ? { ...r, instruction: `Do not retry. Ask the user; they can confirm by typing: /pc ${action}${args.os ? ` ${args.os}` : ''}` }
          : r;
      },
    });
  }

  tools.push({
    name: 'send_job',
    description: 'Send a task to a model on a machine. Returns a job id; the job queues if that machine is busy or on another OS (the PC switches only when free).',
    parameters: {
      type: 'object',
      properties: {
        node: { type: 'string', enum: nodeIds(ctx) },
        model: { type: 'string', description: 'model name on that machine; omit for its default' },
        task: { type: 'string' },
        title: { type: 'string', description: 'a few words for the job list' },
      },
      required: ['node', 'task'],
    },
    async run(args) {
      const node = String(args.node);
      if (!nodeIds(ctx).includes(node)) return { error: `unknown node '${node}'. Known: ${nodeIds(ctx).join(', ')}` };
      const cfg = node === 'laptop' ? undefined : ctx.manager.nodeConfig(node);
      const model = (args.model as string) || (node === 'laptop' ? ctx.config.orchestrator.localJobModel ?? ctx.config.orchestrator.model : cfg?.defaultModel);
      if (!model) return { error: `no model given and '${node}' has no default model` };
      try {
        const job = await ctx.manager.submit({
          model: node === 'laptop' ? model : `${model}@${node}`,
          prompt: String(args.task ?? ''),
          title: args.title ?? String(args.task ?? '').slice(0, 60),
          origin: ctx.origin,
        });
        return { job_id: job.id, status: job.status, model: job.model };
      } catch (err) {
        return { error: (err as Error).message };
      }
    },
  });

  if (ctx.registry.get('claude')) {
    tools.push({
      name: 'ask_claude',
      description: 'Hand a task to Claude (best for coding, architecture, careful review). Never wastes Claude on bulk work. While Claude is limited the job waits for the reset.',
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string' },
          mode: { type: 'string', enum: ['plan', 'code', 'review', 'chat'] },
          fallback_node: { type: 'string', enum: nodeIds(ctx), description: 'run on this machine instead while Claude is limited (answer is labelled)' },
        },
        required: ['task', 'mode'],
      },
      async run(args) {
        const st = ctx.registry.get('claude')!.status?.();
        let fallbackModel: string | undefined;
        if (args.fallback_node) {
          const fnode = String(args.fallback_node);
          const m = fnode === 'laptop' ? ctx.config.orchestrator.localJobModel ?? ctx.config.orchestrator.model : ctx.manager.nodeConfig(fnode)?.defaultModel;
          if (m) fallbackModel = fnode === 'laptop' ? m : `${m}@${fnode}`;
        }
        try {
          const job = await ctx.manager.submit({
            model: 'claude',
            system: MODE_PROMPTS[args.mode] || undefined,
            prompt: String(args.task ?? ''),
            title: `Claude (${args.mode}): ${String(args.task ?? '').slice(0, 50)}`,
            fallbackModel,
            background: false,
            origin: ctx.origin,
          });
          return {
            job_id: job.id,
            claude: st?.state === 'limited' ? `limited until ${new Date(st.until!).toLocaleString()}; ${fallbackModel ? `using ${fallbackModel} instead` : 'the job waits for the reset'}` : 'available',
          };
        } catch (err) {
          return { error: (err as Error).message };
        }
      },
    });
  }

  tools.push({
    name: 'get_status',
    description: 'Current PC state, running jobs, and Claude availability.',
    parameters: { type: 'object', properties: {} },
    async run() {
      return statusSnapshot(ctx);
    },
  });

  tools.push({
    name: 'get_job',
    description: 'Status and result of one job.',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    async run(args) {
      return summariseJob(ctx, String(args.id));
    },
  });

  tools.push({
    name: 'list_jobs',
    description: 'Recent jobs with their status.',
    parameters: { type: 'object', properties: { limit: { type: 'number' } } },
    async run(args) {
      return ctx.manager.store.list({ limit: Math.min(Number(args.limit) || 10, 30) }).map((j) => ({
        id: j.id, status: j.status, reason: j.reason, title: j.title, node: j.node === 'local' ? 'laptop' : j.node, model: j.model,
      }));
    },
  });

  if (ctx.config.orchestrator.webTools !== false) tools.push(...webTools());

  return tools;
}

/** Plain facts for the system prompt and get_status. */
export async function statusSnapshot(ctx: AgentToolContext) {
  const o = await ctx.manager.overview();
  const claude = ctx.registry.get('claude')?.status?.();
  const pc = o.slots[0];
  const active = pc ? o.nodes.find((n) => n.id === pc.power) : undefined;
  const idle = active?.status?.activity.userIdleSeconds;
  const idleNeed = ctx.config.slots.find((s) => s.id === pc?.id)?.userIdleSeconds ?? 600;
  return {
    pc: pc ? (pc.transitioning ? `changing (was ${pc.power})` : pc.power === 'off' ? 'off' : `on: ${pc.power}`) : 'not configured',
    user_active: !active ? 'unknown' : idle === null || idle === undefined ? 'unknown' : idle < idleNeed ? 'yes' : 'no',
    gpu_busy_percent: active?.status?.activity.gpu?.utilAvg ?? null,
    claude: !claude ? 'not configured' : claude.state === 'limited' ? `limited until ${new Date(claude.until!).toLocaleString()}` : claude.state,
    jobs: o.jobs,
    nodes: o.nodes.map((n) => ({ id: n.id, reachable: n.reachable })),
  };
}
