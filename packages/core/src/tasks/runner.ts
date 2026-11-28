/**
 * @file runner.ts
 * @description Task jobs: try-and-fail work for a local model. Whoever submits
 * the task (usually Claude) writes the instructions and a check command that
 * exits 0 when the work is right. A local model then edits files in a private
 * work folder and runs the check, again and again, until it passes or runs out
 * of attempts. The result carries the files and the last check output, so the
 * submitter (or the hub, asking Claude for a hint) can take it from there.
 *
 * Safety: the model can only write inside the work folder and can only run the
 * submitter's check command, but that command runs the model's code. So a node
 * runs tasks only when its config says `tasks.enabled` (off by default), and it
 * should be a machine meant for this (a lab system, not the daily one).
 */

import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import type { ChatCompletion, ChatMessage, ChatRequest, Provider, ToolDef } from '../providers/types';
import { newId } from '../providers/types';

export interface TaskSpec {
  /** What to build or fix, written for the local model. */
  instructions: string;
  /** Shell command run in the work folder; exit code 0 means done. */
  check: string;
  /** Starting files, path relative to the work folder → content. */
  files?: Record<string, string>;
  /** Check runs allowed before giving up. Default 8. */
  maxAttempts?: number;
  /** Per check run. Default 120. */
  checkTimeoutSeconds?: number;
  /** Ask Claude for a hint and try again when the model gets stuck (hub only). Default 1 time. */
  escalate?: number;
  /** Hints so far (from Claude or the submitter), newest last. */
  hints?: string[];
}

export interface TaskResult {
  passed: boolean;
  /** Check runs used in this round. */
  attempts: number;
  files: Record<string, string>;
  /** Tail of the last check run's output. */
  lastOutput: string;
  lastExitCode: number | null;
  /** The model's own last words (why it stopped, what it tried). */
  summary: string;
}

export interface TaskRunOptions {
  provider: Provider;
  model: string;
  workDir: string;
  signal?: AbortSignal;
  /** Streams what's happening (as text) to whoever follows the job. */
  progress?: (text: string) => void;
  /** Extra request fields (think, temperature…). */
  request?: Partial<ChatRequest>;
}

const MAX_FILE_BYTES = 256 * 1024;
const MAX_FILES = 200;
const OUTPUT_TAIL = 6000;

const TOOLS: ToolDef[] = [
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or replace a file in the work folder with the full new content.',
      parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a file from the work folder.',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
  },
  {
    type: 'function',
    function: { name: 'list_files', description: 'List the files in the work folder.', parameters: { type: 'object', properties: {} } },
  },
  {
    type: 'function',
    function: {
      name: 'run_check',
      description: 'Run the check command. Returns its exit code and output. Exit code 0 means the task is done.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'give_up',
      description: 'Stop when you cannot make progress. Explain what you tried and what blocks you.',
      parameters: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'] },
    },
  },
];

/** Resolves a path the model gave inside the work folder, or throws. */
export function safePath(workDir: string, rel: unknown): string {
  if (typeof rel !== 'string' || !rel.trim()) throw new Error('path is required');
  if (path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) throw new Error('use a path relative to the work folder');
  const full = path.resolve(workDir, rel);
  const root = path.resolve(workDir);
  if (full !== root && !full.startsWith(root + path.sep)) throw new Error('path must stay inside the work folder');
  if (full.split(path.sep).includes('.git')) throw new Error('.git is off limits');
  return full;
}

/** Every regular file under `dir` (relative paths, forward slashes), skipping heavy folders. */
export function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (out.length >= MAX_FILES) return;
      if (['node_modules', '.git', '__pycache__', '.venv', 'target', 'dist'].includes(e.name)) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) out.push(path.relative(dir, full).split(path.sep).join('/'));
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out.sort();
}

/** Text files under `dir` for the result (skips binaries and big files). */
export function collectFiles(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const rel of listFiles(dir)) {
    const full = path.join(dir, rel);
    const st = fs.statSync(full);
    if (st.size > MAX_FILE_BYTES) continue;
    const buf = fs.readFileSync(full);
    if (buf.includes(0)) continue; // binary
    files[rel] = buf.toString('utf8');
  }
  return files;
}

/** The check's environment: Noxio's own Node.js first on PATH, so `node test.js` works on every node. */
function checkEnv(): NodeJS.ProcessEnv {
  const key = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  return { ...process.env, [key]: [path.dirname(process.execPath), process.env[key] ?? ''].join(path.delimiter), CI: '1', NO_COLOR: '1' };
}

/** Runs the check command in the work folder; output is the combined tail. */
export function runCheck(command: string, cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<{ code: number | null; output: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    let output = '';
    let timedOut = false;
    // Own process group on POSIX so a timeout kills the whole tree (the shell and what it started).
    const child = spawn(command, { cwd, shell: true, windowsHide: true, detached: process.platform !== 'win32', env: checkEnv() });
    const add = (b: Buffer) => { output = (output + b.toString('utf8')).slice(-OUTPUT_TAIL * 2); };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const kill = () => {
      if (process.platform === 'win32' && child.pid) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
      else if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }
      // A grandchild may still hold the pipes open; don't wait for them forever.
      setTimeout(() => finish(null), 2000).unref?.();
    };
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ code: timedOut ? null : code, output: output.slice(-OUTPUT_TAIL), timedOut });
    };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    const onAbort = () => kill();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (e) => { output += `\n${e.message}`; });
    child.on('close', (code) => finish(code));
  });
}

function systemPrompt(spec: TaskSpec, isWindows: boolean): string {
  return [
    'You work alone on a coding task in a private work folder. Tools: write_file, read_file, list_files, run_check, give_up.',
    'Loop: look at the files, make changes with write_file (always the full file), then run_check. Read the check output carefully and fix the cause. Repeat until run_check returns exit code 0.',
    'Do not explain at length; act with tools. Do not change or delete the check or the test files unless the instructions say so.',
    `The check runs on ${isWindows ? 'Windows (cmd.exe)' : 'Linux (sh)'}: \`${spec.check}\``,
    `You have ${spec.maxAttempts ?? 8} check runs. If you are truly stuck, call give_up with what you tried.`,
  ].join('\n');
}

function userPrompt(spec: TaskSpec, files: string[]): string {
  const parts = [`Task:\n${spec.instructions}`, `Files now: ${files.length ? files.join(', ') : '(none)'}`];
  if (spec.hints?.length) parts.push(`Hints from a senior engineer (earlier attempts got stuck):\n${spec.hints.map((h) => `- ${h}`).join('\n')}`);
  return parts.join('\n\n');
}

/**
 * Runs one round of a task: the model works until the check passes, it gives
 * up, or the attempts run out. Never throws for model mistakes (they are fed
 * back as tool errors); throws only when the provider fails or it's aborted.
 */
export async function runTask(spec: TaskSpec, o: TaskRunOptions): Promise<TaskResult> {
  const maxAttempts = Math.max(1, Math.min(spec.maxAttempts ?? 8, 50));
  const timeoutMs = Math.max(5, Math.min(spec.checkTimeoutSeconds ?? 120, 1800)) * 1000;
  fs.mkdirSync(o.workDir, { recursive: true });
  for (const [rel, content] of Object.entries(spec.files ?? {})) {
    const full = safePath(o.workDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  const say = (t: string) => o.progress?.(t);

  const messages: ChatMessage[] = [
    { role: 'system', content: systemPrompt(spec, process.platform === 'win32') },
    { role: 'user', content: userPrompt(spec, listFiles(o.workDir)) },
  ];
  let attempts = 0;
  let last: { code: number | null; output: string } = { code: null, output: '' };
  let summary = '';
  let nudges = 0;
  let badCalls = 0;
  const maxRounds = maxAttempts * 6 + 4;

  for (let round = 0; round < maxRounds; round++) {
    if (o.signal?.aborted) throw new Error('cancelled');
    let completion: ChatCompletion;
    try {
      completion = await o.provider.chat(
        // max_tokens: room for a whole file in one write_file (Ollama sizes the context from it).
        { think: false, max_tokens: 8192, ...(o.request ?? {}), model: o.model, messages, tools: TOOLS },
        { signal: o.signal, background: true },
      );
    } catch (err) {
      // The engine rejected a malformed tool call (e.g. cut-off JSON in a long write_file):
      // that's the model's mistake, so tell it and let it try again, a few times.
      const msg = (err as Error).message ?? '';
      if (o.signal?.aborted || !/tool call|arguments|JSON/i.test(msg) || ++badCalls > 3) throw err;
      say(`model sent a broken tool call (${msg.slice(0, 120)}); asking it to retry\n`);
      messages.push({ role: 'user', content: `Your last tool call was rejected: ${msg.slice(0, 300)}. Send it again with valid JSON arguments. For long files, keep each write_file under ~300 lines.` });
      continue;
    }
    const msg = completion.choices?.[0]?.message;
    const calls = msg?.tool_calls ?? [];
    const text = typeof msg?.content === 'string' ? msg.content : '';
    if (text.trim()) summary = text.trim();
    messages.push({ role: 'assistant', content: text || null, ...(calls.length ? { tool_calls: calls } : {}) });

    if (!calls.length) {
      // Models sometimes stop to talk. Nudge them back to the tools a couple of times.
      if (++nudges > 2) break;
      messages.push({ role: 'user', content: 'Keep going with the tools: change the files, then call run_check. Call give_up if you are stuck.' });
      continue;
    }

    for (const call of calls) {
      let args: Record<string, unknown> = {};
      try { args = call.function.arguments ? JSON.parse(call.function.arguments) : {}; } catch { /* reported below */ }
      let reply: string;
      try {
        switch (call.function.name) {
          case 'write_file': {
            const full = safePath(o.workDir, args.path);
            const content = typeof args.content === 'string' ? args.content : '';
            if (Buffer.byteLength(content) > MAX_FILE_BYTES) throw new Error('file too large');
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.writeFileSync(full, content);
            say(`wrote ${args.path} (${content.length} chars)\n`);
            reply = 'ok';
            break;
          }
          case 'read_file': {
            const full = safePath(o.workDir, args.path);
            reply = fs.existsSync(full) ? fs.readFileSync(full, 'utf8').slice(0, MAX_FILE_BYTES) : `no such file: ${args.path}`;
            break;
          }
          case 'list_files':
            reply = listFiles(o.workDir).join('\n') || '(empty)';
            break;
          case 'run_check': {
            attempts++;
            say(`check ${attempts}/${maxAttempts}: ${spec.check}\n`);
            const r = await runCheck(spec.check, o.workDir, timeoutMs, o.signal);
            last = r;
            const tail = r.output.trim().split('\n').slice(-6).join('\n');
            say(`  → ${r.timedOut ? 'timed out' : `exit ${r.code}`}${tail ? `\n${tail.replace(/^/gm, '    ')}` : ''}\n`);
            if (r.code === 0) {
              return { passed: true, attempts, files: collectFiles(o.workDir), lastOutput: r.output, lastExitCode: 0, summary };
            }
            if (attempts >= maxAttempts) {
              return { passed: false, attempts, files: collectFiles(o.workDir), lastOutput: r.output, lastExitCode: r.code, summary: summary || 'ran out of check runs' };
            }
            reply = `${r.timedOut ? `timed out after ${timeoutMs / 1000}s` : `exit code ${r.code}`} (check ${attempts} of ${maxAttempts})\n${r.output || '(no output)'}`;
            break;
          }
          case 'give_up': {
            const reason = typeof args.reason === 'string' ? args.reason : 'gave up';
            say(`gave up: ${reason}\n`);
            return { passed: false, attempts, files: collectFiles(o.workDir), lastOutput: last.output, lastExitCode: last.code, summary: reason };
          }
          default:
            reply = `unknown tool '${call.function.name}'`;
        }
      } catch (err) {
        reply = `error: ${(err as Error).message}`;
      }
      messages.push({ role: 'tool', tool_call_id: call.id || newId('call'), name: call.function.name, content: reply });
    }
  }
  return { passed: false, attempts, files: collectFiles(o.workDir), lastOutput: last.output, lastExitCode: last.code, summary: summary || 'stopped without passing the check' };
}

/** The job's answer text: what a reader (Claude, the user) needs first. */
export function taskReport(r: TaskResult, spec: TaskSpec): string {
  const head = r.passed
    ? `PASSED after ${r.attempts} check run${r.attempts === 1 ? '' : 's'}.`
    : `NOT PASSED (${r.attempts} check run${r.attempts === 1 ? '' : 's'}). ${r.summary}`;
  const files = Object.keys(r.files);
  const parts = [head, `check: ${spec.check}`, `files: ${files.join(', ') || '(none)'}`];
  if (!r.passed && r.attempts) {
    const out = r.lastOutput.trim();
    parts.push(`last check: ${r.lastExitCode === null ? 'timed out' : `exit ${r.lastExitCode}`}; last check output:\n${out ? out.split('\n').slice(-30).join('\n') : '(no output)'}`);
  }
  for (const f of files) {
    if (spec.files?.[f] === r.files[f]) continue; // unchanged input
    parts.push(`--- ${f}\n${r.files[f]}`);
  }
  return parts.join('\n\n');
}

/** Prompt for Claude when the local model got stuck: one short, concrete hint. */
export function hintPrompt(spec: TaskSpec, r: TaskResult): string {
  const files = Object.entries(r.files).map(([f, c]) => `--- ${f}\n${c.slice(0, 8000)}`).join('\n\n');
  return [
    'A small local model is working on a coding task and got stuck. Give it ONE short, concrete hint (2-5 sentences, may include a small code snippet) that gets it past the current failure. Do not solve the whole task unless it is tiny. Reply with the hint only.',
    `Task:\n${spec.instructions}`,
    `Check command: ${spec.check}`,
    spec.hints?.length ? `Earlier hints:\n${spec.hints.map((h) => `- ${h}`).join('\n')}` : '',
    `Its last words: ${r.summary}`,
    `Last check output:\n${r.lastOutput.slice(-4000)}`,
    `Files:\n${files}`,
  ].filter(Boolean).join('\n\n');
}
