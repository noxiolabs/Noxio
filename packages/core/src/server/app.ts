/**
 * @file app.ts
 * @description `noxio serve`: the headless core as one HTTP service.
 *
 * OpenAI-compatible (for Claude Code proxies, OpenCode, chat UIs, scripts):
 *   GET  /v1/models
 *   POST /v1/chat/completions      model = local model | claude[/x] | model@node | noxio | auto
 *                                  (auto: the laptop model hands real work to the PC's model and the
 *                                   session stays there; see auto.ts)
 * Noxio:
 *   GET  /health                   open; liveness only
 *   POST /v1/messages              Anthropic Messages format (for Claude Code / Anthropic SDKs)
 *   POST /noxio/models/pull        { model[@node], as? } download a model (NDJSON progress)
 *   GET  /ui (and /)               open; the status page (its data calls need the token)
 *   GET  /chat                     open; the chat page (orchestrator or any model; calls need the token)
 *   GET  /noxio/status             this machine (+ hub view when it has nodes)
 *   POST /noxio/jobs               submit { model, prompt | messages, title?, priority?, fallbackModel?, background?, task? }
 *   GET  /noxio/jobs               ?status=a,b&limit=n
 *   GET  /noxio/jobs/:id
 *   GET  /noxio/jobs/:id/events    ?after=seq&follow=1  (NDJSON; resume after a drop with ?after=)
 *   POST /noxio/jobs/:id/cancel | /approve
 *   POST /noxio/power              { slot?, action: on|off|switch|status, os?, approved? }
 *   POST /v1/uploads?name=x.torrent  raw body (max 10 MB): saves an attachment on this machine, returns { path }
 * Chats (the chat page; kept on this machine, see chats/bridge.ts):
 *   GET  /noxio/chats              list, newest first (no messages)
 *   POST /noxio/chats              { title?, responder? } new chat
 *   GET  /noxio/chats/:id          the whole chat
 *   PATCH /noxio/chats/:id         { title?, responder? }   (responder: noxio | claude | <node> | model@node)
 *   DELETE /noxio/chats/:id
 *   POST /noxio/chats/:id/messages { content, to?, images? } adds the message; the reply runs on the hub (202).
 *        images: paths from POST /v1/uploads (png/jpg/webp/gif, up to 4); they move into the chat
 *   GET  /noxio/chats/:id/images/:name  an image attached to that chat
 *   POST /noxio/chats/:id/permission { id, allow }  answers Claude's request to edit a file or run a command
 *   POST /noxio/chats/:id/stop
 *   GET  /noxio/chats/:id/events   SSE: the chat, then live changes (msg | delta | chat)
 */

import http from 'http';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { runSystemTool, systemInfo, systemToolDefs } from '../tools/system-tools';
import { UI_HTML } from './ui';
import { CHAT_HTML } from './chat-page';
import { KeepAwake } from '../nodes/keep-awake';
import { AnthropicStream, estimateTokens, toAnthropicMessage, toChatRequestFromMessages } from './anthropic';
import type { NoxioConfig } from '../kernel/config';
import { createFileStore } from '../kernel/file-store';
import { setSettingsStore, type SettingsStore } from '../kernel/settings';
import { ProviderRegistry } from '../providers/registry';
import { createOllamaProvider } from '../providers/ollama';
import { createOpenAICompatProvider } from '../providers/openai-compat';
import { claudeWorkDir, createClaudeCodeProvider } from '../providers/claude-code';
import { OllamaProcess } from '../providers/ollama-process';
import { ProviderError, chunk, newId, type ChatChunk, type ChatCompletion, type ChatRequest, type ModelInfo } from '../providers/types';
import { JobStore, FINISHED } from '../jobs/store';
import { JobManager } from '../jobs/manager';
import { ActivityMonitor } from '../nodes/activity';
import { loadPlugins, type PluginHost } from '../plugins/loader';
import { runAgent } from '../agent/orchestrator';
import { ChatStore, imageType } from '../chats/store';
import { ChatBridge } from '../chats/bridge';
import { AUTO_MODEL, AutoRouter, ROUTER_PROMPT, autoSessionKey, textOf } from './auto';
import type { AgentToolContext } from '../agent/tools';
import { HttpError, Router, sendJson, startNdjson, startSse, type Req } from './http';

export const VERSION: string = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')).version; } catch { return '0.0.0'; }
})();

export interface Core {
  config: NoxioConfig;
  home: string;
  settings: SettingsStore;
  registry: ProviderRegistry;
  store: JobStore;
  manager: JobManager;
  plugins: PluginHost;
  activity: ActivityMonitor;
  router: Router;
  servers: http.Server[];
  log: (m: string) => void;
  close(): Promise<void>;
}

export interface CoreOptions {
  /** Directory relative plugin paths resolve against (the config file's folder). */
  configDir?: string;
  log?: (m: string) => void;
  /** Skip GPU/idle sampling (tests). */
  noActivity?: boolean;
  pollMs?: number;
}

const REQUEST_FIELDS = ['temperature', 'top_p', 'max_tokens', 'seed', 'stop', 'response_format', 'tools', 'tool_choice', 'think'] as const;

function toChatRequest(body: any): ChatRequest {
  if (!body || typeof body.model !== 'string' || !Array.isArray(body.messages)) {
    throw new HttpError(400, 'model (string) and messages (array) are required', 'invalid_request');
  }
  const req: ChatRequest = { model: body.model, messages: body.messages };
  for (const f of REQUEST_FIELDS) if (body[f] !== undefined) (req as any)[f] = body[f];
  if (body.max_completion_tokens !== undefined && req.max_tokens === undefined) req.max_tokens = body.max_completion_tokens;
  return req;
}

/**
 * One core per home folder: two would run the same jobs twice. The lock holds
 * the pid; a lock left by a process that no longer exists is taken over.
 */
function acquireLock(home: string): () => void {
  const file = path.join(home, 'serve.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
      return () => { try { if (fs.readFileSync(file, 'utf8') === String(process.pid)) fs.rmSync(file); } catch { /* gone */ } };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const pid = Number(fs.readFileSync(file, 'utf8'));
      let alive = false;
      try { process.kill(pid, 0); alive = pid !== process.pid; } catch (e) { alive = (e as NodeJS.ErrnoException).code === 'EPERM'; }
      if (alive) throw new Error(`another noxio serve (pid ${pid}) is already using ${home}`);
      fs.rmSync(file, { force: true });
    }
  }
  throw new Error(`could not lock ${home}`);
}

const UPLOAD_MAX = 10 * 1024 * 1024;

function readRaw(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []; let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, `upload over ${limit / 1024 / 1024} MB`, 'too_large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export async function createCore(config: NoxioConfig, home: string, opts: CoreOptions = {}): Promise<Core> {
  const log = opts.log ?? ((m: string) => console.log(`[${new Date().toISOString()}] ${m}`));
  fs.mkdirSync(home, { recursive: true });
  const releaseLock = acquireLock(home);
  const settings = createFileStore(path.join(home, 'state.json'));
  setSettingsStore(settings);

  let ollamaProc: OllamaProcess | undefined;
  if (config.ollama.manage) {
    ollamaProc = new OllamaProcess({
      url: config.ollama.url, command: config.ollama.command, modelsDir: config.ollama.modelsDir,
      logFile: path.join(home, 'ollama.log'), log,
    });
    await ollamaProc.start();
  }

  const registry = new ProviderRegistry();
  registry.add(createOllamaProvider({ url: config.ollama.url, keepAlive: config.ollama.keepAlive, numCtx: config.ollama.numCtx, maxAutoCtx: config.ollama.maxAutoCtx, models: config.models }));
  for (const oc of config.openaiCompat) registry.add(createOpenAICompatProvider(oc));
  if (config.claude.enabled) {
    registry.add(createClaudeCodeProvider({
      command: config.claude.command,
      commandArgs: config.claude.commandArgs,
      workDir: claudeWorkDir(home),
      timeoutSeconds: config.claude.timeoutSeconds,
      dailyBackgroundLimit: config.claude.dailyBackgroundLimit,
      backgroundReserve: config.claude.backgroundReserve,
      defaultModel: config.claude.defaultModel,
      store: settings,
    }));
  }

  const plugins = await loadPlugins(config, home, log, opts.configDir ?? home);
  for (const p of plugins.providers) registry.add(p);

  const store = new JobStore(path.join(home, 'jobs'));
  const keepAwake = new KeepAwake(log);
  const manager = new JobManager(config, store, registry, { log, pollMs: opts.pollMs, workDir: path.join(home, 'work'), keepAwake });
  for (const pc of plugins.powerControllers) manager.addPowerController(pc);

  const activity = new ActivityMonitor();
  if (!opts.noActivity) activity.start();

  const agentCtx = (origin: string): AgentToolContext => ({ manager, registry, config, origin });
  const nodeModelCache = (id: string): ModelInfo[] => settings.get(`nodeModels.${id}`, []) as ModelInfo[];

  async function listModels(): Promise<ModelInfo[]> {
    const local = await registry.allModels();
    const remote = await Promise.all([...manager.nodes.values()].map(async (n) => {
      if (!(await manager.nodeMaybeUp(n.id))) return nodeModelCache(n.id);
      try {
        // A system that may be off shouldn't hold up the whole list.
        const models = await Promise.race([
          n.models(),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('slow')), 2500).unref?.()),
        ]);
        settings.set(`nodeModels.${n.id}`, models);
        return models;
      } catch {
        return nodeModelCache(n.id);
      }
    }));
    return [{ id: 'noxio', provider: 'noxio' }, { id: AUTO_MODEL, provider: 'noxio' }, ...local, ...remote.flat()];
  }

  const router = new Router({ token: config.token, allowedClients: config.allowedClients, log });

  router.on('GET', '/health', (_req, res) => sendJson(res, 200, { ok: true, nodeId: config.nodeId, version: VERSION }), true);

  // The status page. Public HTML; everything it shows comes from token-checked calls.
  const page = (html: string) => (_req: unknown, res: http.ServerResponse) => {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
      'content-security-policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: blob:; frame-ancestors 'self'",
      'x-frame-options': 'SAMEORIGIN', 'referrer-policy': 'no-referrer',
    });
    res.end(html);
  };
  const ui = page(UI_HTML);
  router.on('GET', '/ui', ui as any, true);
  router.on('GET', '/', ui as any, true);
  router.on('GET', '/chat', page(CHAT_HTML) as any, true);

  router.on('GET', '/noxio/status', async (_req, res) => {
    const claude = registry.get('claude')?.status?.();
    const body: Record<string, unknown> = {
      nodeId: config.nodeId,
      version: VERSION,
      jobs: manager.localCounts(),
      keepAwake: keepAwake.active,
      activity: activity.current(),
      allowUncensored: config.allowUncensored,
      providers: { claude: claude ?? null, ollama: ollamaProc ? { managed: ollamaProc.state, error: ollamaProc.lastError } : { managed: false } },
      plugins: { loaded: plugins.loaded.map((p) => p.name), failed: plugins.failed },
    };
    if (manager.nodes.size) body.hub = await manager.overview();
    sendJson(res, 200, body);
  });

  /**
   * Downloads a model into this machine's Ollama (or, for 'model@node', the
   * node's), streaming Ollama's progress as NDJSON. Holds the machine awake
   * meanwhile: a big download outlasts Windows' idle sleep. `as` adds a short name.
   */
  router.on('POST', '/noxio/models/pull', async (req, res) => {
    const b = await req.body();
    if (typeof b.model !== 'string' || !b.model) throw new HttpError(400, 'model is required', 'invalid_request');
    const at = b.model.lastIndexOf('@');
    const ctrl = new AbortController();
    res.on('close', () => { if (!res.writableFinished) ctrl.abort(); });
    if (at > 0) {
      const nodeId = b.model.slice(at + 1);
      const bare = b.model.slice(0, at);
      const client = manager.nodes.get(nodeId);
      if (!client) throw new HttpError(404, `unknown node '${nodeId}'`, 'not_found');
      manager.assertAllowed(nodeId, bare);
      if (typeof b.as === 'string') manager.assertAllowed(nodeId, b.as);
      const up = await client.request('/noxio/models/pull', { method: 'POST', body: JSON.stringify({ model: bare, as: b.as }), signal: ctrl.signal, timeoutMs: 15000 });
      if (!up.ok || !up.body) {
        const e = (await up.json().catch(() => null)) as any;
        throw new HttpError(up.status || 502, e?.error?.message ?? `${nodeId}: HTTP ${up.status}`, e?.error?.code ?? 'node_error');
      }
      const out = startNdjson(res);
      for await (const chunk of up.body as any) res.write(chunk);
      out.end();
      return;
    }
    manager.assertAllowed('local', b.model);
    if (typeof b.as === 'string') manager.assertAllowed('local', b.as);
    const key = `pull:${b.model}`;
    keepAwake.acquire(key);
    try {
      let up: Response;
      try {
        up = await fetch(`${config.ollama.url.replace(/\/$/, '')}/api/pull`, { method: 'POST', body: JSON.stringify({ model: b.model, stream: true }), signal: ctrl.signal });
      } catch {
        throw new HttpError(503, `Ollama is not reachable at ${config.ollama.url}`, 'engine_unavailable');
      }
      if (!up.ok || !up.body) throw new HttpError(502, `Ollama pull returned HTTP ${up.status}`, 'engine_error');
      const out = startNdjson(res);
      let ok = false;
      let buf = '';
      for await (const chunk of up.body as any) {
        buf += Buffer.from(chunk).toString('utf8');
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line) continue;
          const ev = JSON.parse(line);
          if (ev.status === 'success') ok = true;
          out.line(ev);
        }
      }
      if (ok && typeof b.as === 'string' && b.as) {
        const cp = await fetch(`${config.ollama.url.replace(/\/$/, '')}/api/copy`, { method: 'POST', body: JSON.stringify({ source: b.model, destination: b.as }) });
        out.line(cp.ok ? { status: `named ${b.as}` } : { error: `could not name it ${b.as} (HTTP ${cp.status})` });
      }
      out.end();
    } finally {
      keepAwake.release(key);
    }
  });

  router.on('GET', '/v1/models', async (_req, res) => {
    const models = await listModels();
    sendJson(res, 200, {
      object: 'list',
      data: models.map((m) => ({ id: m.id, object: 'model', owned_by: m.node ?? m.provider, uncensored: m.uncensored ?? manager.isUncensored(m.id.split('@')[0]), size_bytes: m.sizeBytes })),
    });
  });

  /**
   * Runs one chat on whatever serves the model (the agent, a local model, or a
   * node as an interactive job), streaming OpenAI-format chunks to `onChunk`.
   * `onComment` gets "why it's waiting" lines for node jobs.
   */
  async function runChat(creq: ChatRequest, ip: string, signal: AbortSignal, onChunk: (c: ChatChunk) => void, onComment?: (t: string) => void): Promise<ChatCompletion> {
    const resolved = await registry.resolve(creq.model, [...manager.nodes.keys()]);
    if (resolved.kind === 'agent') return runAgent(creq.messages, agentCtx('chat'), { signal, onChunk, extraTools: plugins.tools });
    if (resolved.kind === 'local') {
      manager.assertAllowed('local', resolved.model);
      return resolved.provider.chat({ ...creq, model: resolved.model }, { signal, onChunk });
    }
    // A model on another node: an interactive job, so it queues fairly and shows in the job list.
    const job = await manager.submit({ model: creq.model, messages: creq.messages, request: creq, background: false, origin: `api:${ip}`, title: 'chat' });
    onComment?.(`noxio job ${job.id}`);
    return followJob(job.id, creq.model, signal, onChunk, onComment);
  }

  /**
   * Streams an interactive job's output as OpenAI chunks until it finishes.
   * With `onApproval`, a job that stops to ask for the user's OK is left
   * parked: `onApproval` gets the question and the reply ends there.
   */
  async function followJob(id: string, model: string, signal: AbortSignal, onChunk: (c: ChatChunk) => void, onComment?: (t: string) => void,
    onApproval?: (question: string) => string, after = 0): Promise<ChatCompletion> {
    let failed: string | undefined;
    let parked: string | undefined;
    const ctrl = new AbortController();
    const relay = () => ctrl.abort();
    signal.addEventListener('abort', relay);
    try {
      await store.follow(id, after, (ev) => {
        if (ev.type === 'delta') onChunk(chunk(id, model, ev.data));
        else if (ev.type === 'status' && ev.data?.status === 'needs-approval' && onApproval && !parked) {
          parked = onApproval(ev.data?.reason ?? 'this needs your OK first');
          ctrl.abort();
        } else if (ev.type === 'status' && ev.data?.reason) onComment?.(ev.data.reason);
        else if (ev.type === 'note') onComment?.(ev.data?.message ?? '');
        else if (ev.type === 'done') onChunk(chunk(id, model, {}, ev.data?.completion?.choices?.[0]?.finish_reason ?? 'stop', ev.data?.completion?.usage));
        else if (ev.type === 'error') failed = ev.data?.message;
      }, ctrl.signal);
    } finally {
      signal.removeEventListener('abort', relay);
    }
    if (parked !== undefined && !signal.aborted) {
      onChunk(chunk(id, model, { content: parked }));
      onChunk(chunk(id, model, {}, 'stop'));
      return { id, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, message: { role: 'assistant', content: parked }, finish_reason: 'stop' }] };
    }
    const done = store.get(id)!;
    if (failed || done.status !== 'done') throw new HttpError(502, failed ?? done.error ?? `job ${done.status}`, 'job_failed');
    return { ...done.completion!, model, noxio: { ...(done.completion?.noxio ?? { provider: 'node' }), node: done.node, note: done.note, job: id } as any };
  }

  /**
   * The virtual model 'auto' (see auto.ts): picks who answers, shows it as a
   * reasoning line ("→ model"), then runs the request on the same path as
   * naming that model directly. Waiting lines also go out as reasoning, so the
   * client shows them without adding them to the conversation.
   */
  async function runAuto(creq: ChatRequest, req: Req, signal: AbortSignal, onChunk: (c: ChatChunk) => void, onComment?: (t: string) => void): Promise<ChatCompletion> {
    const key = autoSessionKey(req.raw.headers, creq.messages);
    const d = await auto.route(creq, key);
    const rid = newId('auto');
    const say = (t: string) => onChunk(chunk(rid, d.target, { reasoning: t }));
    if (d.newTurn) say(`→ ${d.target}${d.why === 'sticky' || d.why === 'router' ? '' : ` (${d.why})`}\n`);
    const routed: ChatRequest = { ...creq, model: d.target, messages: d.messages };
    const comment = (t: string) => { if (t && !t.startsWith('noxio job ')) say(`${t}\n`); onComment?.(t); };
    const resolved = await registry.resolve(d.target, [...manager.nodes.keys()]);
    if (resolved.kind !== 'node') return runChat(routed, req.ip, signal, onChunk, comment);
    let jobId = d.approveJob && store.get(d.approveJob) && !FINISHED.includes(store.get(d.approveJob)!.status) ? d.approveJob : undefined;
    // A parked job resumes after its earlier events (the question it already asked).
    let after = 0;
    if (jobId) { after = store.get(jobId)!.seq; manager.approve(jobId); say('approved, going ahead\n'); }
    else {
      const job = await manager.submit({ model: d.target, messages: routed.messages, request: routed, background: false, origin: `api:${req.ip}`, title: 'opencode' });
      jobId = job.id;
    }
    const parkedJob = jobId;
    return followJob(jobId, d.target, signal, onChunk, comment, (question) => {
      auto.park(key, parkedJob, d.target);
      return `⏸ ${question}\n\nReply **approve** to go ahead, or start your message with **@noxio** to keep this on the laptop.`;
    }, after);
  }

  /** Any chat request: 'auto' goes through the router, everything else straight to its model. */
  const runAny = (creq: ChatRequest, req: Req, signal: AbortSignal, onChunk: (c: ChatChunk) => void, onComment?: (t: string) => void) =>
    creq.model === AUTO_MODEL ? runAuto(creq, req, signal, onChunk, onComment) : runChat(creq, req.ip, signal, onChunk, onComment);

  router.on('POST', '/v1/chat/completions', async (req, res) => {
    const body = await req.body();
    const creq = toChatRequest(body);
    const ctrl = new AbortController();
    res.on('close', () => { if (!res.writableFinished) ctrl.abort(); });
    if (!body.stream) {
      sendJson(res, 200, await runAny(creq, req, ctrl.signal, () => {}));
      return;
    }
    // Errors before the first chunk still get a proper HTTP error.
    let sse: ReturnType<typeof startSse> | null = null;
    const open = () => (sse ??= startSse(res));
    const keepalive = setInterval(() => sse?.comment('waiting'), 15_000);
    try {
      await runAny(creq, req, ctrl.signal, (c) => open().data(c), (t) => open().comment(t));
      open().done();
    } catch (err) {
      if (!sse) throw err;
      open().data({ error: { message: (err as Error).message, type: 'provider_error' } });
      open().done();
    } finally {
      clearInterval(keepalive);
    }
  });

  // Anthropic Messages format (Claude Code with ANTHROPIC_BASE_URL, Anthropic SDKs). See anthropic.ts.
  const anthropicError = (res: http.ServerResponse, status: number, message: string) => {
    const type = status === 401 ? 'authentication_error' : status === 403 ? 'permission_error' : status === 404 ? 'not_found_error'
      : status === 429 ? 'rate_limit_error' : status === 400 ? 'invalid_request_error' : status === 529 || status === 503 ? 'overloaded_error' : 'api_error';
    sendJson(res, status, { type: 'error', error: { type, message } });
  };
  router.on('POST', '/v1/messages/count_tokens', async (req, res) => {
    sendJson(res, 200, { input_tokens: estimateTokens(await req.body()) });
  });
  router.on('POST', '/v1/messages', async (req, res) => {
    const body = await req.body();
    let creq: ChatRequest;
    try { creq = toChatRequestFromMessages(body); } catch (err) { anthropicError(res, 400, (err as Error).message); return; }
    const ctrl = new AbortController();
    res.on('close', () => { if (!res.writableFinished) ctrl.abort(); });
    if (!body.stream) {
      try {
        sendJson(res, 200, toAnthropicMessage(await runAny(creq, req, ctrl.signal, () => {}), body.model));
      } catch (err) {
        anthropicError(res, (err as any).status ?? 502, (err as Error).message);
      }
      return;
    }
    let started = false;
    const send = (event: string, data: unknown) => {
      if (!started) {
        started = true;
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      }
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const out = new AnthropicStream(body.model, send);
    const keepalive = setInterval(() => { if (started) send('ping', { type: 'ping' }); }, 15_000);
    try {
      await runAny(creq, req, ctrl.signal, (c) => out.chunk(c), () => { out.start(); });
      out.end();
      res.end();
    } catch (err) {
      if (!started) anthropicError(res, (err as any).status ?? 502, (err as Error).message);
      else { out.error((err as Error).message); res.end(); }
    } finally {
      clearInterval(keepalive);
    }
  });

  router.on('POST', '/noxio/jobs', async (req, res) => {
    const b = await req.body();
    if (typeof b.model !== 'string') throw new HttpError(400, 'model is required', 'invalid_request');
    const job = await manager.submit({
      model: b.model,
      prompt: b.prompt,
      system: b.system,
      messages: b.messages,
      request: b.request ? toChatRequest({ model: b.model, messages: b.messages ?? [], ...b.request }) : undefined,
      title: b.title,
      priority: b.priority === 'urgent' ? 'urgent' : 'normal',
      background: b.background !== false,
      fallbackModel: b.fallbackModel,
      task: b.task,
      origin: b.origin ?? `api:${req.ip}`,
    });
    sendJson(res, 201, job);
  });

  router.on('GET', '/noxio/jobs', (req, res) => {
    const status = req.query.get('status')?.split(',').filter(Boolean) as any;
    const limit = Number(req.query.get('limit') ?? 50);
    const jobs = store.list({ status, limit }).map(({ request, completion, task, taskResult, ...rest }) => ({ ...rest, text: rest.text && rest.text.length > 500 ? `${rest.text.slice(0, 500)}…` : rest.text }));
    sendJson(res, 200, { data: jobs });
  });

  const getJob = (req: Req) => {
    const job = store.get(req.params.id);
    if (!job) throw new HttpError(404, `no job '${req.params.id}'`, 'not_found');
    return job;
  };
  router.on('GET', '/noxio/jobs/:id', (req, res) => sendJson(res, 200, getJob(req)));

  router.on('GET', '/noxio/jobs/:id/events', async (req, res) => {
    const job = getJob(req);
    const after = Number(req.query.get('after') ?? 0);
    const out = startNdjson(res);
    if (req.query.get('follow') !== '1' || FINISHED.includes(job.status)) {
      for (const ev of store.events(job.id, after)) out.line(ev);
      out.end();
      return;
    }
    const ctrl = new AbortController();
    res.on('close', () => ctrl.abort());
    const keepalive = setInterval(() => out.line({ seq: -1, t: Date.now(), type: 'ping' }), 15_000);
    try {
      await store.follow(job.id, after, (ev) => out.line(ev), ctrl.signal);
    } finally {
      clearInterval(keepalive);
    }
    out.end();
  });

  router.on('POST', '/noxio/jobs/:id/cancel', (req, res) => sendJson(res, 200, manager.cancel(getJob(req).id)));
  router.on('POST', '/noxio/jobs/:id/approve', (req, res) => sendJson(res, 200, manager.approve(getJob(req).id)));

  router.on('POST', '/noxio/power', async (req, res) => {
    const b = await req.body();
    const slot = b.slot ?? config.slots[0]?.id;
    if (!slot) throw new HttpError(404, 'no slots configured', 'not_found');
    const action = b.action ?? 'status';
    if (!['on', 'off', 'switch', 'status'].includes(action)) throw new HttpError(400, 'action must be on, off, switch or status', 'invalid_request');
    sendJson(res, 200, await manager.powerAction(slot, action, b.os, b.approved === true));
  });

  // Attachments from the chat page (e.g. a .torrent file): saved under <home>/uploads so a tool can
  // read them by path. Raw body, 10 MB cap, files older than 7 days are removed on each upload.
  const uploads = path.join(home, 'uploads');
  router.on('POST', '/v1/uploads', async (req, res) => {
    const name = path.basename(req.query.get('name') || 'file').replace(/[^\w .()-]/g, '_').replace(/^\.+/, '').slice(0, 120) || 'file';
    const data = await readRaw(req.raw, UPLOAD_MAX);
    if (!data.length) throw new HttpError(400, 'empty upload', 'invalid_request');
    fs.mkdirSync(uploads, { recursive: true, mode: 0o700 });
    const now = Date.now();
    for (const f of fs.readdirSync(uploads)) {
      const fp = path.join(uploads, f);
      try { if (now - fs.statSync(fp).mtimeMs > 7 * 86_400_000) fs.unlinkSync(fp); } catch { /* gone already */ }
    }
    const file = path.join(uploads, `${now.toString(36)}-${name}`);
    fs.writeFileSync(file, data, { mode: 0o600 });
    log(`upload saved: ${file} (${data.length} bytes)`);
    sendJson(res, 200, { path: file, name, size: data.length });
  });

  const chats = new ChatStore(path.join(home, 'chats'));
  // The PC model 'auto' and image messages go to: orchestrator.autoPc, else the first uncensored node's default.
  const pcTarget = (): string | undefined => {
    const want = config.orchestrator.autoPc;
    if (want) { const t = bridge.resolveTarget(want); return typeof t === 'string' ? t : undefined; }
    const n = config.nodes.find((x) => x.defaultModel && x.allowUncensored !== false) ?? config.nodes.find((x) => x.defaultModel);
    return n ? `${n.defaultModel}@${n.id}` : undefined;
  };
  const bridge = new ChatBridge({
    chats, manager, jobs: store, ctx: agentCtx, extraTools: () => plugins.tools,
    hasClaude: () => !!registry.get('claude'), visionTarget: pcTarget, log,
    // ask_claude for stuck PC models: Claude (default model) with no tools, 3 min at most.
    advise: registry.get('claude') ? async (system, input) => {
      const r = await registry.resolve('claude');
      if (r.kind !== 'local') throw new Error('Claude is not available on this hub');
      const out = await r.provider.chat({ model: r.model, messages: [{ role: 'system', content: system }, { role: 'user', content: input }] }, { signal: AbortSignal.timeout(180_000) });
      return textOf(out.choices[0]?.message?.content ?? '').trim();
    } : undefined,
    // Auto mode's reviewer: Claude Haiku with no tools, 45 s at most.
    judge: async (system, input) => {
      const r = await registry.resolve('claude/haiku');
      if (r.kind !== 'local') throw new Error('Claude is not available on this hub');
      const out = await r.provider.chat({ model: r.model, messages: [{ role: 'system', content: system }, { role: 'user', content: input }] }, { signal: AbortSignal.timeout(45_000) });
      return textOf(out.choices[0]?.message?.content ?? '');
    },
    claudeAgent: () => {
      const c = config.claude;
      if (!c.enabled || !c.agentDir || !registry.get('claude')) return undefined;
      return {
        command: c.command, commandArgs: c.commandArgs, model: c.defaultModel,
        cwd: c.agentDir.replace(/^~(?=$|\/)/, os.homedir()),
        timeoutMs: (c.agentTimeoutMinutes ?? 60) * 60_000,
        approvalTimeoutMs: (c.approvalWaitMinutes ?? 30) * 60_000,
      };
    },
  });
  const laptopModel = () => config.orchestrator.localJobModel ?? config.orchestrator.model;
  const auto = new AutoRouter({
    laptop: laptopModel,
    pc: pcTarget,
    resolve: (name) => bridge.resolveTarget(name),
    classify: async (message, prev) => {
      const r = await registry.resolve(laptopModel());
      if (r.kind !== 'local') throw new Error(`laptop model '${laptopModel()}' is not on this machine`);
      const user = `${prev ? `Previous reply (start): ${prev}\n\n` : ''}New message: ${message}`;
      const out = await r.provider.chat({ model: r.model, messages: [{ role: 'system', content: ROUTER_PROMPT }, { role: 'user', content: user }], max_tokens: 4, temperature: 0, think: false }, { signal: AbortSignal.timeout(20_000) });
      return /\bPC\b/i.test(textOf(out.choices[0]?.message?.content ?? '')) ? 'pc' : 'laptop';
    },
    cancelJob: (id) => { manager.cancel(id); },
    settings, log,
  });
  const getChat = (req: Req) => {
    const c = chats.get(req.params.id);
    if (!c) throw new HttpError(404, `no chat '${req.params.id}'`, 'not_found');
    return c;
  };
  const responderOf = (v: unknown): string | undefined => {
    if (v === undefined) return undefined;
    const t = bridge.resolveTarget(String(v));
    if (typeof t !== 'string') throw new HttpError(400, t.error, 'invalid_request');
    return t;
  };
  router.on('GET', '/noxio/chats', (_req, res) => sendJson(res, 200, { data: chats.list().map((c) => ({ ...c, running: bridge.isRunning(c.id) })) }));
  router.on('POST', '/noxio/chats', async (req, res) => {
    const b = await req.body();
    sendJson(res, 201, chats.create({ title: typeof b.title === 'string' ? b.title.slice(0, 120) : undefined, responder: responderOf(b.responder), auto: b.auto === true }));
  });
  router.on('GET', '/noxio/chats/:id', (req, res) => sendJson(res, 200, { ...getChat(req), running: bridge.isRunning(req.params.id) }));
  router.on('PATCH', '/noxio/chats/:id', async (req, res) => {
    const c = getChat(req);
    const b = await req.body();
    const fields: { title?: string; responder?: string; auto?: boolean } = {};
    if (typeof b.title === 'string') fields.title = b.title.slice(0, 120);
    if (typeof b.auto === 'boolean') fields.auto = b.auto;
    if (b.responder !== undefined) fields.responder = responderOf(b.responder);
    const { messages, ...rest } = chats.setChat(c.id, fields, bridge.isRunning(c.id));
    sendJson(res, 200, rest);
  });
  router.on('DELETE', '/noxio/chats/:id', (req, res) => {
    const c = getChat(req);
    bridge.stop(c.id);
    sendJson(res, 200, { deleted: chats.delete(c.id) });
  });
  router.on('POST', '/noxio/chats/:id/messages', async (req, res) => {
    const c = getChat(req);
    const b = await req.body();
    const images: string[] = [];
    if (b.images !== undefined) {
      if (!Array.isArray(b.images) || b.images.length > 4) throw new HttpError(400, 'images must be a list of up to 4 upload paths', 'invalid_request');
      for (const p of b.images) {
        const abs = typeof p === 'string' ? path.resolve(p) : '';
        // Only files the upload endpoint saved, so a message can't pull in other files on the hub.
        if (!abs || path.dirname(abs) !== path.resolve(uploads) || !imageType(path.basename(abs)) || !fs.existsSync(abs)) {
          throw new HttpError(400, `not an uploaded image: ${String(p)}`, 'invalid_request');
        }
        images.push(abs);
      }
    }
    if (typeof b.content !== 'string' && !images.length) throw new HttpError(400, 'content is required', 'invalid_request');
    sendJson(res, 202, bridge.send(c.id, typeof b.content === 'string' ? b.content : '', typeof b.to === 'string' ? b.to : undefined, images));
  });
  router.on('GET', '/noxio/chats/:id/images/:name', (req, res) => {
    const c = getChat(req);
    const name = req.params.name;
    const file = c.messages.some((m) => m.images?.includes(name)) ? chats.imagePath(name) : undefined;
    if (!file) throw new HttpError(404, `no image '${name}' in this chat`, 'not_found');
    const data = fs.readFileSync(file);
    res.writeHead(200, { 'content-type': imageType(name) ?? 'application/octet-stream', 'content-length': data.length, 'cache-control': 'private, max-age=86400' });
    res.end(data);
  });
  // System tools for chat models on this machine (a PC node). The hub asks the user before
  // commands and edits; this only executes, as this service's user.
  const toolsCfg = () => (config.tools?.enabled ? { workDir: config.tools.workDir || home, home } : undefined);
  router.on('GET', '/noxio/tools', (_req, res) => {
    const t = toolsCfg();
    if (!t) throw new HttpError(404, 'tools are not enabled on this node (tools.enabled)', 'not_found');
    sendJson(res, 200, { info: systemInfo(t), tools: systemToolDefs(t) });
  });
  router.on('POST', '/noxio/tools/run', async (req, res) => {
    const t = toolsCfg();
    if (!t) throw new HttpError(404, 'tools are not enabled on this node (tools.enabled)', 'not_found');
    const b = await req.body();
    if (typeof b.tool !== 'string') throw new HttpError(400, 'tool is required', 'invalid_request');
    log(`tool ${b.tool}: ${JSON.stringify(b.args ?? {}).slice(0, 200)}`);
    sendJson(res, 200, { result: await runSystemTool(t, b.tool, b.args && typeof b.args === 'object' ? b.args : {}) });
  });
  router.on('POST', '/noxio/chats/:id/permission', async (req, res) => {
    const c = getChat(req);
    const b = await req.body();
    if (typeof b.id !== 'string' || typeof b.allow !== 'boolean') throw new HttpError(400, 'id (string) and allow (true/false) are required', 'invalid_request');
    if (!bridge.answerPermission(c.id, b.id, b.allow)) throw new HttpError(409, 'nothing is waiting for that answer (already answered, stopped or timed out)', 'conflict');
    sendJson(res, 200, { ok: true });
  });
  router.on('POST', '/noxio/chats/:id/stop', (req, res) => sendJson(res, 200, { stopped: bridge.stop(getChat(req).id) }));
  router.on('GET', '/noxio/chats/:id/events', (req, res) => {
    const c = getChat(req);
    const sse = startSse(res);
    sse.data({ type: 'snapshot', chat: { ...c, running: bridge.isRunning(c.id) } });
    const on = (ev: unknown) => sse.data(ev);
    chats.on(c.id, on);
    const keepalive = setInterval(() => sse.comment('ping'), 15_000);
    res.on('close', () => { clearInterval(keepalive); chats.off(c.id, on); });
  });
  bridge.resume();

  for (const r of plugins.routes) router.on(r.method, r.path, r.handler);

  manager.start();

  const servers: http.Server[] = [];
  const hosts = Array.isArray(config.server.host) ? config.server.host : [config.server.host];
  const listen = (host: string) => new Promise<void>((resolve, reject) => {
    const srv = http.createServer((rq, rs) => void router.handle(rq, rs));
    srv.requestTimeout = 0; // long streams
    let first = true;
    srv.on('error', (err: NodeJS.ErrnoException) => {
      // A cable address that isn't up yet: keep trying instead of crashing.
      if (err.code === 'EADDRNOTAVAIL') {
        log(`can't listen on ${host}:${config.server.port} yet (address not up); retrying in 30s`);
        setTimeout(() => srv.listen(config.server.port, host), 30_000).unref();
        if (first) { first = false; resolve(); }
      } else if (first) {
        first = false;
        reject(new Error(`can't listen on ${host}:${config.server.port}: ${err.message}`));
      } else {
        log(`server on ${host}:${config.server.port} failed: ${err.message}`);
      }
    });
    srv.listen(config.server.port, host, () => { first = false; log(`listening on http://${host}:${config.server.port} (node '${config.nodeId}')`); resolve(); });
    servers.push(srv);
  });
  try {
    await Promise.all(hosts.map(listen));
  } catch (err) {
    // Never run the scheduler without the API (e.g. another copy already holds the port).
    manager.stop();
    activity.stop();
    keepAwake.stop();
    servers.forEach((s) => s.close());
    await ollamaProc?.stop();
    releaseLock();
    throw err;
  }

  return {
    config, home, settings, registry, store, manager, plugins, activity, router, servers, log,
    async close() {
      chats.flush();
      manager.stop();
      activity.stop();
      keepAwake.stop();
      for (const p of plugins.plugins) await p.deactivate?.();
      await ollamaProc?.stop();
      await Promise.all(servers.map((s) => new Promise<void>((r) => { s.closeAllConnections?.(); s.close(() => r()); })));
      releaseLock();
    },
  };
}

export { ProviderError };
