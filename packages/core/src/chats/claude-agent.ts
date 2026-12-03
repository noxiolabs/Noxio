/**
 * @file claude-agent.ts
 * @description One turn of Claude Code as a full agent, for the chat page: the
 * official CLI (`claude -p`) runs in the configured workspace with its normal
 * tools, settings, CLAUDE.md files and memory. Reading and searching run as
 * Claude Code's own permission rules allow; anything that would ask (edits,
 * commands) is sent to the host over the CLI's stdio permission protocol and
 * waits for the user's Approve/Deny in the chat (denied after a timeout).
 *
 * Each chat is its own Claude Code session (`--session-id` on the first turn,
 * `--resume` after), so follow-ups keep their context. Like the provider,
 * ANTHROPIC_API_KEY is removed from the child's environment so this never
 * turns into paid API use.
 */

import { spawn } from 'child_process';

export interface AgentApproval {
  /** The CLI's request id; the answer must quote it. */
  id: string;
  tool: string;
  /** One line for the button row, e.g. "Run: npm test". */
  title: string;
  /** The command, or the file and the change, shortened for a phone screen. */
  detail: string;
  /** The tool's raw input (for Auto mode's check). */
  input: Record<string, any>;
}

export interface AgentImage { mediaType: string; data: string }

export interface AgentTurnOptions {
  command: string;
  commandArgs?: string[];
  cwd: string;
  sessionId: string;
  /** false on a chat's first Claude turn (creates the session), true after. */
  resume: boolean;
  prompt: string;
  images?: AgentImage[];
  appendSystemPrompt?: string;
  model?: string;
  signal: AbortSignal;
  timeoutMs: number;
  approvalTimeoutMs: number;
  onText: (delta: string) => void;
  onStep: (line: string) => void;
  /** What each tool returned (text), e.g. for checking the reply's details against it. */
  onToolResult?: (text: string) => void;
  /** Resolves true to allow. */
  askApproval: (a: AgentApproval) => Promise<boolean>;
}

export interface AgentTurnResult { text: string; error?: string }

const short = (s: unknown, n: number): string => {
  const t = typeof s === 'string' ? s : JSON.stringify(s ?? '');
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

/** A tool call as one line for the "steps" list. */
export function describeToolUse(name: string, input: Record<string, any>): string {
  switch (name) {
    case 'Read': return `read ${input.file_path ?? ''}`;
    case 'Glob': return `find ${input.pattern ?? ''}${input.path ? ` in ${input.path}` : ''}`;
    case 'Grep': return `search "${short(input.pattern, 60)}"${input.path ? ` in ${input.path}` : ''}`;
    case 'Bash': return `$ ${short(input.command, 160)}`;
    case 'Edit': case 'MultiEdit': return `edit ${input.file_path ?? ''}`;
    case 'Write': return `write ${input.file_path ?? ''}`;
    case 'WebFetch': return `fetch ${input.url ?? ''}`;
    case 'WebSearch': return `web search "${short(input.query, 80)}"`;
    default: return `${name} ${short(input, 120)}`;
  }
}

/** A permission request as a title and a short detail for the chat. */
export function describeApproval(tool: string, input: Record<string, any>, description?: string): { title: string; detail: string } {
  switch (tool) {
    case 'Bash': return { title: description ? `Run: ${short(description, 80)}` : 'Run a command', detail: short(input.command, 1200) };
    case 'Edit': return { title: `Edit ${input.file_path ?? 'a file'}`, detail: `- ${short(input.old_string, 500)}\n+ ${short(input.new_string, 500)}` };
    case 'MultiEdit': return { title: `Edit ${input.file_path ?? 'a file'} (${input.edits?.length ?? 0} changes)`, detail: short((input.edits ?? []).map((e: any) => `- ${short(e.old_string, 200)}\n+ ${short(e.new_string, 200)}`).join('\n'), 1200) };
    case 'Write': return { title: `Write ${input.file_path ?? 'a file'}`, detail: short(input.content, 800) };
    default: return { title: description ? short(description, 100) : `Use ${tool}`, detail: short(input, 800) };
  }
}

/** Runs one user turn to the end (or until stopped). Never throws; errors come back in `error`. */
export function runClaudeAgent(o: AgentTurnOptions): Promise<AgentTurnResult> {
  const args = [
    ...(o.commandArgs ?? []),
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--permission-mode', 'default', '--permission-prompt-tool', 'stdio',
    ...(o.resume ? ['--resume', o.sessionId] : ['--session-id', o.sessionId]),
  ];
  if (o.model) args.push('--model', o.model);
  if (o.appendSystemPrompt) args.push('--append-system-prompt', o.appendSystemPrompt);
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  delete env.CLAUDECODE;

  return new Promise((resolve) => {
    let text = '';
    let needsGap = false;
    let result: any = null;
    let stderr = '';
    let buf = '';
    let done = false;
    const pending = new Set<string>();
    const child = spawn(o.command, args, { cwd: o.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const send = (obj: unknown) => { if (!child.stdin.destroyed) child.stdin.write(`${JSON.stringify(obj)}\n`); };
    const finish = (error?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      o.signal.removeEventListener('abort', onAbort);
      if (child.exitCode === null) child.kill('SIGTERM');
      resolve({ text, ...(error ? { error } : {}) });
    };
    const timer = setTimeout(() => finish(`Claude took longer than ${Math.round(o.timeoutMs / 60000)} min and was stopped`), o.timeoutMs);
    const onAbort = () => finish('stopped');
    o.signal.addEventListener('abort', onAbort);
    if (o.signal.aborted) { finish('stopped'); return; }

    const answer = (id: string, allow: boolean, input: unknown, why?: string) => {
      if (!pending.delete(id) || done) return;
      send({ type: 'control_response', response: { subtype: 'success', request_id: id, response: allow
        ? { behavior: 'allow', updatedInput: input }
        : { behavior: 'deny', message: why ?? 'The user denied this in the Noxio chat.' } } });
    };

    const onLine = (line: string) => {
      let ev: any;
      try { ev = JSON.parse(line); } catch { return; }
      if (ev.type === 'stream_event') {
        const e = ev.event;
        if (e?.type === 'content_block_start' && e.content_block?.type === 'text' && text) needsGap = true;
        if (e?.type === 'content_block_delta' && e.delta?.type === 'text_delta' && e.delta.text) {
          const t = (needsGap ? '\n\n' : '') + e.delta.text;
          needsGap = false;
          text += t;
          o.onText(t);
        }
      } else if (ev.type === 'user' && o.onToolResult) {
        for (const c of ev.message?.content ?? []) {
          if (c.type !== 'tool_result') continue;
          const t = typeof c.content === 'string' ? c.content : (c.content ?? []).map((x: any) => (x.type === 'text' ? x.text : '')).join('\n');
          if (t) o.onToolResult(t);
        }
      } else if (ev.type === 'assistant') {
        for (const c of ev.message?.content ?? []) if (c.type === 'tool_use') o.onStep(describeToolUse(c.name, c.input ?? {}));
      } else if (ev.type === 'control_request' && ev.request?.subtype === 'can_use_tool') {
        const r = ev.request;
        const id = String(ev.request_id);
        pending.add(id);
        const d = describeApproval(r.tool_name, r.input ?? {}, r.description);
        const wait = setTimeout(() => answer(id, false, r.input, 'Nobody approved this in the Noxio chat in time.'), o.approvalTimeoutMs);
        o.askApproval({ id, tool: r.tool_name, ...d, input: r.input ?? {} })
          .then((ok) => answer(id, ok, r.input), () => answer(id, false, r.input))
          .finally(() => clearTimeout(wait));
      } else if (ev.type === 'control_request') {
        // Other host requests (none expected): say no so the CLI doesn't wait.
        send({ type: 'control_response', response: { subtype: 'error', request_id: ev.request_id, error: 'not supported by Noxio' } });
      } else if (ev.type === 'result') {
        result = ev;
        child.stdin.end();
      }
    };

    child.stdout.on('data', (d: Buffer) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) onLine(line); }
    });
    child.stderr.on('data', (d: Buffer) => { stderr = (stderr + d.toString()).slice(-2000); });
    child.on('error', (err) => finish(`could not run '${o.command}': ${err.message}`));
    child.on('close', (code) => {
      if (result?.is_error) finish(String(result.result ?? 'Claude reported an error'));
      else if (result) { if (!text && typeof result.result === 'string') { text = result.result; o.onText(text); } finish(); }
      else finish(code === 0 ? undefined : (stderr.trim().split('\n').pop() || `Claude exited with code ${code}`));
    });

    const content: any[] = [{ type: 'text', text: o.prompt }];
    for (const im of o.images ?? []) content.push({ type: 'image', source: { type: 'base64', media_type: im.mediaType, data: im.data } });
    send({ type: 'user', message: { role: 'user', content } });
  });
}
