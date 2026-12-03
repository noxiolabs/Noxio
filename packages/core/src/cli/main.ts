#!/usr/bin/env node
/**
 * @file main.ts
 * @description The `noxio` command.
 *
 *   noxio serve [--config FILE]          run the headless core
 *   noxio status                         this machine, the PC, jobs, Claude
 *   noxio models
 *   noxio chat [MODEL]                   chat (default: the orchestrator, model 'noxio')
 *   noxio run MODEL PROMPT… [--wait] [--title T] [--urgent] [--fallback MODEL]
 *   noxio task MODEL --check CMD [--dir DIR] [--out DIR] [--attempts N] [--escalate N] INSTRUCTIONS…
 *                                        try-and-fail loop: a local model edits DIR's files until CMD exits 0
 *   noxio pull MODEL[@NODE] [--as NAME]   download a model on this machine or a node
 *   noxio jobs [list|show|watch|cancel|approve] [ID]
 *   noxio pc [status|on|off|switch] [OS] [--yes]
 *   noxio mcp                            MCP server on stdio (for Claude Code)
 *   noxio config [path|show]             (show hides tokens)
 *   noxio token                          print this machine's token (for pairing)
 *   noxio ui                             print the status page link (with the token)
 *
 * Client commands find the server via --url/--token, NOXIO_URL/NOXIO_TOKEN, or this machine's config.
 */

import path from 'path';
import readline from 'readline';
import fs from 'fs';
import { loadConfig, noxioHome, ConfigError } from '../kernel/config';
import { NoxioClient, findServer } from './client';
import { collectFiles } from '../tasks/runner';

const VERSION: string = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')).version; } catch { return '0.0.0'; }
})();

const tty = process.stdout.isTTY;
const dim = (s: string) => (tty ? `\x1b[2m${s}\x1b[0m` : s);
const bold = (s: string) => (tty ? `\x1b[1m${s}\x1b[0m` : s);

function parse(argv: string[]) {
  const pos: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=', 2);
      if (v !== undefined) flags[k] = v;
      else if (['url', 'token', 'config', 'title', 'fallback', 'limit', 'check', 'dir', 'out', 'attempts', 'escalate', 'as'].includes(k) && argv[i + 1] !== undefined) flags[k] = argv[++i];
      else flags[k] = true;
    } else pos.push(a);
  }
  return { pos, flags };
}

const ago = (t: number) => {
  const s = Math.round((Date.now() - t) / 1000);
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`;
};

async function main(): Promise<void> {
  const { pos, flags } = parse(process.argv.slice(2));
  const cmd = pos.shift() ?? 'help';
  const client = () => new NoxioClient(findServer({ url: flags.url as string, token: flags.token as string, config: flags.config as string }));

  switch (cmd) {
    case 'serve': {
      const { createCore } = await import('../server/app');
      const { config, file, created } = loadConfig(flags.config ? path.resolve(String(flags.config)) : undefined);
      if (created) console.log(`created ${file} (edit it to add nodes and plugins)`);
      const home = process.env.NOXIO_HOME ? noxioHome() : path.dirname(file);
      const core = await createCore(config, home, { configDir: path.dirname(file) });
      const shutdown = async (sig: string) => {
        core.log(`${sig}: shutting down`);
        await core.close();
        process.exit(0);
      };
      process.on('SIGINT', () => void shutdown('SIGINT'));
      process.on('SIGTERM', () => void shutdown('SIGTERM'));
      return;
    }

    case 'status': {
      const s = await client().get('/noxio/status');
      console.log(`${bold(s.nodeId)}  v${s.version}  jobs here: ${s.jobs.running} running, ${s.jobs.queued} queued`);
      const g = s.activity?.gpu;
      console.log(`  GPU ${g ? `${g.util}% (avg ${g.utilAvg}%), ${g.memUsedMB}/${g.memTotalMB} MB` : 'n/a'}   user idle: ${s.activity?.userIdleSeconds != null ? `${s.activity.userIdleSeconds}s` : 'unknown'}`);
      const c = s.providers?.claude;
      if (c) console.log(`  Claude: ${c.state}${c.until ? ` until ${new Date(c.until).toLocaleString()}` : ''}`);
      if (s.plugins?.loaded?.length) console.log(`  plugins: ${s.plugins.loaded.join(', ')}`);
      for (const f of s.plugins?.failed ?? []) console.log(`  plugin FAILED: ${f.path}: ${f.error}`);
      if (s.hub) {
        for (const sl of s.hub.slots) console.log(`  ${bold(sl.id)}: ${sl.transitioning ? `changing (was ${sl.power})` : sl.power}${sl.lastError ? `  [${sl.lastError}]` : ''}`);
        for (const n of s.hub.nodes) {
          const a = n.status?.activity;
          console.log(`    ${n.id.padEnd(9)} ${n.reachable ? 'up  ' : dim('down')} ${n.reachable ? `jobs ${n.status.jobs.running}/${n.status.jobs.queued}  gpu ${a?.gpu?.utilAvg ?? '?'}%${a?.net ? `  net ${Math.round((a.net.rxKBps + a.net.txKBps) / 1024 * 10) / 10} MB/s` : ''}${a?.cpu ? `  cpu ${a.cpu.utilAvg}%` : ''}  idle ${a?.userIdleSeconds ?? '?'}s` : ''}${n.allowUncensored ? '  uncensored ok' : ''}`);
        }
        const j = s.hub.jobs;
        console.log(`  jobs: ${j.running} running, ${j.queued} queued, ${j.waiting} waiting, ${j.needsApproval} need your OK`);
      }
      return;
    }

    case 'models': {
      const m = await client().get('/v1/models');
      for (const x of m.data) console.log(`${x.id}${x.uncensored ? dim('  (uncensored)') : ''}`);
      return;
    }

    case 'chat': {
      const c = client();
      const model = pos[0] ?? 'noxio';
      const history: { role: string; content: string }[] = [];
      const interactive = !!process.stdin.isTTY;
      const rl = readline.createInterface({ input: process.stdin, output: interactive ? process.stdout : undefined, prompt: bold('you> ') });
      // Piped input: read every line first (the stream may close before the first answer arrives).
      const lines: AsyncIterable<string> | string[] = interactive ? rl : await (async () => { const all: string[] = []; for await (const l of rl) all.push(l); return all; })();
      if (interactive) console.log(dim(`chatting with ${model}. /jobs /approve ID /cancel ID /pc … work in the noxio chat. Ctrl-D to quit.`));
      const prompt = () => { if (interactive) rl.prompt(); };
      prompt();
      for await (const line of lines) {
        if (!line.trim()) { prompt(); continue; }
        if (!interactive) console.log(bold('you> ') + line);
        history.push({ role: 'user', content: line });
        process.stdout.write(bold(`${model}> `));
        try {
          const text = await c.chatStream(model, history, {
            text: (t) => process.stdout.write(t),
            reasoning: (t) => process.stdout.write(dim(t)),
          });
          history.push({ role: 'assistant', content: text });
        } catch (err) {
          process.stdout.write(`error: ${(err as Error).message}`);
          history.pop();
        }
        process.stdout.write('\n');
        prompt();
      }
      return;
    }

    case 'run': {
      const [model, ...words] = pos;
      if (!model || !words.length) throw new Error('usage: noxio run MODEL PROMPT… [--wait]');
      const c = client();
      const job = await c.post('/noxio/jobs', {
        model, prompt: words.join(' '), title: flags.title, priority: flags.urgent ? 'urgent' : 'normal',
        fallbackModel: flags.fallback, origin: 'cli',
      });
      console.log(`job ${bold(job.id)} queued (${job.model})`);
      if (flags.wait) await watch(c, job.id);
      return;
    }

    case 'task': {
      const [model, ...words] = pos;
      if (!model || !words.length || typeof flags.check !== 'string') {
        throw new Error('usage: noxio task MODEL --check "CMD" [--dir DIR] [--out DIR] [--attempts N] [--escalate N] INSTRUCTIONS…');
      }
      const files = typeof flags.dir === 'string' ? collectFiles(path.resolve(flags.dir)) : undefined;
      const c = client();
      const job = await c.post('/noxio/jobs', {
        model, title: flags.title ?? `task: ${words.join(' ').slice(0, 40)}`, origin: 'cli',
        task: {
          instructions: words.join(' '), check: flags.check, files,
          maxAttempts: flags.attempts ? Number(flags.attempts) : undefined,
          escalate: flags.escalate !== undefined ? Number(flags.escalate) : undefined,
        },
      });
      console.log(`task ${bold(job.id)} queued (${job.model}${files ? `, ${Object.keys(files).length} files` : ''})`);
      if (flags.wait === false || flags['no-wait']) return;
      await watch(c, job.id);
      const done = await c.get(`/noxio/jobs/${job.id}`);
      const r = done.taskResult;
      if (r) {
        // Never writes over the input folder: results go to --out (default ./noxio-task-<id>).
        const out = path.resolve(typeof flags.out === 'string' ? flags.out : `noxio-task-${job.id}`);
        for (const [rel, content] of Object.entries(r.files as Record<string, string>)) {
          const full = path.resolve(out, rel);
          if (!full.startsWith(out + path.sep)) continue;
          fs.mkdirSync(path.dirname(full), { recursive: true });
          fs.writeFileSync(full, content);
        }
        console.log(`${r.passed ? 'passed' : 'NOT passed'}; files in ${out}`);
        if (!r.passed) process.exitCode = 2;
      }
      return;
    }

    case 'pull': {
      const [model] = pos;
      if (!model) throw new Error('usage: noxio pull MODEL[@NODE] [--as NAME]');
      const s = findServer({ url: flags.url as string, token: flags.token as string, config: flags.config as string });
      const res = await fetch(`${s.url}/noxio/models/pull`, {
        method: 'POST', headers: { authorization: `Bearer ${s.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model, as: typeof flags.as === 'string' ? flags.as : undefined }),
      });
      if (!res.ok || !res.body) throw new Error(((await res.json().catch(() => null)) as any)?.error?.message ?? `HTTP ${res.status}`);
      let buf = '';
      let lastPct = -1;
      let lastStatus = '';
      let failed = false;
      for await (const chunk of res.body as any) {
        buf += Buffer.from(chunk).toString('utf8');
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line) continue;
          const ev = JSON.parse(line);
          if (ev.error) { failed = true; console.log(`error: ${ev.error}`); continue; }
          if (ev.total && ev.completed !== undefined) {
            const pct = Math.floor((ev.completed / ev.total) * 100);
            if (pct !== lastPct && (pct % 5 === 0 || !tty)) { lastPct = pct; process.stdout.write(`${tty ? '\r' : ''}${ev.status}: ${pct}% of ${(ev.total / 1e9).toFixed(1)} GB${tty ? '' : '\n'}`); }
          } else if (ev.status !== lastStatus) { lastStatus = ev.status; process.stdout.write(`${tty && lastPct >= 0 ? '\n' : ''}${ev.status}\n`); lastPct = -1; }
        }
      }
      if (failed) process.exitCode = 1;
      return;
    }

    case 'jobs': {
      const c = client();
      const sub = pos[0] ?? 'list';
      const id = pos[1];
      if (sub === 'list') {
        const { data } = await c.get(`/noxio/jobs?limit=${flags.limit ?? 20}`);
        for (const j of data) {
          console.log(`${j.id}  ${j.status.padEnd(14)} ${(j.node === 'local' ? 'here' : j.node).padEnd(8)} ${ago(j.createdAt).padStart(4)}  ${j.title ?? j.model}${j.reason ? dim(`  (${j.reason})`) : ''}`);
        }
        return;
      }
      if (!id) throw new Error(`usage: noxio jobs ${sub} ID`);
      if (sub === 'show') {
        const j = await c.get(`/noxio/jobs/${id}`);
        console.log(`${bold(j.id)} ${j.status}${j.reason ? ` (${j.reason})` : ''}  ${j.model}${j.note ? `\nnote: ${j.note}` : ''}${j.error ? `\nerror: ${j.error}` : ''}`);
        if (j.text) console.log(`\n${j.text}`);
        return;
      }
      if (sub === 'watch') return watch(c, id);
      if (sub === 'cancel') { await c.post(`/noxio/jobs/${id}/cancel`); console.log('cancelled'); return; }
      if (sub === 'approve') { const j = await c.post(`/noxio/jobs/${id}/approve`); console.log(`approved: ${j.id} is ${j.status}`); return; }
      throw new Error(`unknown: noxio jobs ${sub}`);
    }

    case 'pc': {
      const action = pos[0] ?? 'status';
      const r = await client().post('/noxio/power', { action, os: pos[1], approved: !!flags.yes });
      console.log(r.message + (r.needsApproval ? '\n(add --yes to do it anyway)' : ''));
      return;
    }

    case 'mcp': {
      const { runMcp } = await import('./mcp');
      await runMcp(client(), VERSION);
      return;
    }

    case 'config': {
      const { config, file } = loadConfig(flags.config ? path.resolve(String(flags.config)) : undefined);
      if (pos[0] === 'path') { console.log(file); return; }
      const hidden = JSON.parse(JSON.stringify(config));
      hidden.token = '<hidden>';
      for (const n of hidden.nodes) n.token = '<hidden>';
      console.log(JSON.stringify(hidden, null, 2));
      return;
    }

    case 'token': {
      const { config } = loadConfig(flags.config ? path.resolve(String(flags.config)) : undefined);
      console.log(config.token);
      return;
    }

    case 'ui': {
      const s = findServer({ url: flags.url as string, token: flags.token as string, config: flags.config as string });
      console.log(`${s.url.replace(/\/$/, '')}/ui#token=${encodeURIComponent(s.token)}`);
      return;
    }

    case 'version':
    case '--version':
      console.log(VERSION);
      return;

    default: {
      const src = fs.readFileSync(__filename, 'utf8');
      const usage = src.match(/\/\*\*[\s\S]*?\*\//)?.[0].split('\n').filter((l) => /^\s\*\s{3}noxio|Client commands/.test(l)).map((l) => l.replace(/^\s\*\s?/, '')).join('\n');
      console.log(usage ?? 'see packages/core/src/cli/main.ts');
    }
  }
}

async function watch(c: NoxioClient, id: string): Promise<void> {
  let lastReason = '';
  for await (const ev of c.events(id, 0, true)) {
    if (ev.type === 'delta' && ev.data?.content) process.stdout.write(ev.data.content);
    else if (ev.type === 'status' && ev.data?.reason && ev.data.reason !== lastReason) {
      lastReason = ev.data.reason;
      process.stdout.write(dim(`[${ev.data.status}: ${ev.data.reason}]\n`));
    } else if (ev.type === 'note') process.stdout.write(dim(`[${ev.data?.message}]\n`));
    else if (ev.type === 'error') process.stdout.write(`\nerror: ${ev.data?.message}\n`);
  }
  const j = await c.get(`/noxio/jobs/${id}`);
  process.stdout.write(`\n${dim(`[${j.status}]`)}\n`);
}

main().catch((err) => {
  console.error(err instanceof ConfigError ? err.message : `error: ${(err as Error).message}`);
  process.exit(1);
});
