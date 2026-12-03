/**
 * @file mcp.ts
 * @description `noxio mcp`: an MCP server on stdio, so Claude Code (or any MCP
 * client) can hand work to Noxio: run prompts on local/PC models, queue jobs,
 * read results. It's a thin bridge to a running `noxio serve` (local or the
 * hub over the network).
 *
 *   claude mcp add noxio -- noxio mcp --url http://10.0.0.1:11200 --token <hub token>
 *
 * Deliberately no approve/power tools: switching the PC and approving jobs
 * stay with the user.
 */

import readline from 'readline';
import { NoxioClient } from './client';

interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run(args: any, c: NoxioClient): Promise<unknown>;
}

const MAX_TEXT = 20_000;
const clip = (t: string | undefined) => (t && t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT)}\n… [truncated: ${t.length} chars total; read the rest with noxio_job and offset]` : t);

async function waitFor(c: NoxioClient, id: string, seconds: number): Promise<any> {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const job = await c.get(`/noxio/jobs/${encodeURIComponent(id)}`);
    if (['done', 'failed', 'cancelled'].includes(job.status) || Date.now() >= deadline) return job;
    await new Promise((r) => setTimeout(r, Math.min(2000, Math.max(200, deadline - Date.now()))));
  }
}

function jobView(job: any, offset = 0) {
  const text: string | undefined = job.text;
  return {
    id: job.id, status: job.status, reason: job.reason, model: job.model, node: job.node, title: job.title,
    note: job.note, error: job.error,
    ...(job.taskResult ? { passed: job.taskResult.passed, check_runs: job.taskResult.attempts, hints: job.task?.hints } : {}),
    result: text === undefined ? undefined : clip(text.slice(offset)),
  };
}

const TOOLS: Tool[] = [
  {
    name: 'noxio_models',
    description: 'List models Noxio can run: local ones, PC ones as model@node (e.g. qwen@xwin), claude, and noxio (the orchestrator). Uncensored models are flagged.',
    inputSchema: { type: 'object', properties: {} },
    run: async (_a, c) => (await c.get('/v1/models')).data.map((m: any) => ({ id: m.id, uncensored: m.uncensored || undefined })),
  },
  {
    name: 'noxio_status',
    description: 'PC state (off / which OS), whether the user is using it, job counts, Claude availability.',
    inputSchema: { type: 'object', properties: {} },
    run: async (_a, c) => c.get('/noxio/status'),
  },
  {
    name: 'noxio_run',
    description: 'Run one prompt on a Noxio model and wait for the answer (up to timeout_seconds; then returns the job id to check later). Good for bulk, long or uncensored work you want to keep off Claude.',
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string', description: 'e.g. orchestrator, gemma-26b@xwin' },
        prompt: { type: 'string' },
        system: { type: 'string' },
        title: { type: 'string' },
        timeout_seconds: { type: 'number', description: 'default 300, max 1800' },
      },
      required: ['model', 'prompt'],
    },
    run: async (a, c) => {
      const job = await c.post('/noxio/jobs', { model: a.model, prompt: a.prompt, system: a.system, title: a.title ?? 'from Claude', origin: 'mcp', background: true });
      return jobView(await waitFor(c, job.id, Math.min(Number(a.timeout_seconds) || 300, 1800)));
    },
  },
  {
    name: 'noxio_submit_job',
    description: "Queue a job without waiting. Jobs for a PC system that isn't running wait until the PC is free (Noxio never takes the PC while the user uses it). Returns the job id.",
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string' },
        prompt: { type: 'string' },
        system: { type: 'string' },
        title: { type: 'string' },
        fallback_model: { type: 'string', description: 'for model "claude": run this instead while Claude is limited' },
        priority: { type: 'string', enum: ['normal', 'urgent'] },
      },
      required: ['model', 'prompt'],
    },
    run: async (a, c) => {
      const job = await c.post('/noxio/jobs', { model: a.model, prompt: a.prompt, system: a.system, title: a.title, fallbackModel: a.fallback_model, priority: a.priority, origin: 'mcp' });
      return { id: job.id, status: job.status };
    },
  },
  {
    name: 'noxio_run_task',
    description: [
      'Hand try-and-fail coding work to a local model: it edits files in a private work folder and runs your check command until the check exits 0 (or it runs out of attempts).',
      'You write: clear instructions, the starting files (include the test file), and a check command (e.g. "python -m pytest -q" or "node test.js").',
      "When it's stuck, Noxio asks Claude for one hint and lets it try again (escalate, default 1).",
      'Runs only on machines with tasks enabled (xwin/xubuntu); queues like any job, so it may wait for the PC. Returns the job id unless wait_seconds > 0; the result has passed, the changed files and the last check output.',
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string', description: 'e.g. qwen3.5-35b-heretic@xubuntu' },
        instructions: { type: 'string' },
        check: { type: 'string', description: 'shell command run in the work folder; exit 0 = done' },
        files: { type: 'object', additionalProperties: { type: 'string' }, description: 'path → content' },
        max_attempts: { type: 'number', description: 'check runs per round, default 8' },
        check_timeout_seconds: { type: 'number', description: 'default 120' },
        escalate: { type: 'number', description: 'how many times to ask Claude for a hint when stuck (default 1, 0 = never)' },
        title: { type: 'string' },
        wait_seconds: { type: 'number', description: 'wait this long for the result (max 1800); default 0' },
      },
      required: ['model', 'instructions', 'check'],
    },
    run: async (a, c) => {
      const job = await c.post('/noxio/jobs', {
        model: a.model, title: a.title ?? 'task from Claude', origin: 'mcp', background: true,
        task: { instructions: a.instructions, check: a.check, files: a.files, maxAttempts: a.max_attempts, checkTimeoutSeconds: a.check_timeout_seconds, escalate: a.escalate },
      });
      const wait = Math.min(Number(a.wait_seconds) || 0, 1800);
      return jobView(wait ? await waitFor(c, job.id, wait) : job);
    },
  },
  {
    name: 'noxio_job',
    description: 'Status and result of a job. wait_seconds > 0 waits for it to finish. offset skips that many characters of the result (for long results).',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, wait_seconds: { type: 'number' }, offset: { type: 'number' } }, required: ['id'] },
    run: async (a, c) => jobView(await waitFor(c, a.id, Math.min(Number(a.wait_seconds) || 0, 1800)), Number(a.offset) || 0),
  },
  {
    name: 'noxio_jobs',
    description: 'Recent jobs (newest first) with status and why they are waiting.',
    inputSchema: { type: 'object', properties: { limit: { type: 'number' }, status: { type: 'string', description: 'comma-separated, e.g. queued,waiting,running' } } },
    run: async (a, c) => (await c.get(`/noxio/jobs?limit=${Math.min(Number(a.limit) || 20, 100)}${a.status ? `&status=${encodeURIComponent(a.status)}` : ''}`)).data
      .map((j: any) => ({ id: j.id, status: j.status, reason: j.reason, model: j.model, title: j.title })),
  },
  {
    name: 'noxio_cancel_job',
    description: 'Cancel a job.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    run: async (a, c) => jobView(await c.post(`/noxio/jobs/${encodeURIComponent(a.id)}/cancel`)),
  },
];

export async function runMcp(client: NoxioClient, version: string): Promise<void> {
  const out = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + '\n');
  const rl = readline.createInterface({ input: process.stdin });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let msg: any;
    try { msg = JSON.parse(line); } catch { out({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); continue; }
    const { id, method, params } = msg;
    if (id === undefined) continue; // notifications (initialized, cancelled…)
    try {
      let result: unknown;
      if (method === 'initialize') {
        result = {
          protocolVersion: params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'noxio', version },
          instructions: 'Noxio runs prompts on the user\'s local and PC models. Use it for bulk, long-running, brute-force or uncensored work to save Claude usage. PC jobs queue until the PC is free.',
        };
      } else if (method === 'ping') {
        result = {};
      } else if (method === 'tools/list') {
        result = { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
      } else if (method === 'tools/call') {
        const tool = TOOLS.find((t) => t.name === params?.name);
        if (!tool) throw Object.assign(new Error(`unknown tool ${params?.name}`), { rpc: -32602 });
        try {
          const r = await tool.run(params.arguments ?? {}, client);
          result = { content: [{ type: 'text', text: typeof r === 'string' ? r : JSON.stringify(r, null, 2) }] };
        } catch (err) {
          result = { content: [{ type: 'text', text: `Error: ${(err as Error).message}` }], isError: true };
        }
      } else {
        throw Object.assign(new Error(`method not found: ${method}`), { rpc: -32601 });
      }
      out({ jsonrpc: '2.0', id, result });
    } catch (err) {
      out({ jsonrpc: '2.0', id, error: { code: (err as any).rpc ?? -32603, message: (err as Error).message } });
    }
  }
}
