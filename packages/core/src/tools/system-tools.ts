/**
 * @file system-tools.ts
 * @description Tools a chat model can use on the machine this Noxio runs on
 * (a PC node): run a command, read / write / edit a file, list a folder. The hub
 * runs the conversation and asks the user before anything in NEEDS_OK; the node
 * just executes, as its own (limited) service user, with relative paths taken
 * from `tools.workDir` (e.g. the LAB drive). Outputs are capped so a big file or
 * a chatty command can't flood the model's context.
 */

import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { BROWSER_TOOL_DEF, runBrowser } from './browser';

export interface SystemToolsConfig {
  workDir: string;
  /** Noxio home, for the browser profile. */
  home?: string;
}

/** Tools that change something: the hub waits for the user's Approve before running them. */
export const NEEDS_OK = new Set(['run_command', 'write_file', 'edit_file']);

/** True when this call waits for the user's OK (browser clicks and typing too). */
export function needsOk(tool: string, args: Record<string, any>): boolean {
  return NEEDS_OK.has(tool) || (tool === 'browser' && (args.action === 'click' || args.action === 'type'));
}

const OUTPUT_CHARS = 20_000;
const READ_BYTES = 200_000;

const isWin = process.platform === 'win32';

export function systemInfo(cfg: SystemToolsConfig) {
  return {
    os: isWin ? 'windows' : process.platform,
    shell: isWin ? 'PowerShell' : 'bash',
    workDir: cfg.workDir,
    user: os.userInfo().username,
    hostname: os.hostname(),
  };
}

/** OpenAI-style tool definitions, worded for this machine. */
export function systemToolDefs(cfg: SystemToolsConfig, shell = isWin ? 'PowerShell' : 'bash') {
  const def = (name: string, description: string, properties: Record<string, unknown>, required: string[]) =>
    ({ type: 'function' as const, function: { name, description, parameters: { type: 'object', properties, required } } });
  return [
    def('run_command', `Run a ${shell} command on this machine and get its output and exit code. Runs in ${cfg.workDir} unless cwd is given. The user approves each command first.`,
      { command: { type: 'string' }, cwd: { type: 'string' }, timeout_seconds: { type: 'number', description: 'default 120, max 900' } }, ['command']),
    def('read_file', 'Read a text file. Relative paths are inside the work folder. Use offset/limit (lines) for big files.',
      { path: { type: 'string' }, offset: { type: 'number' }, limit: { type: 'number' } }, ['path']),
    def('list_dir', 'List a folder: names, file sizes and subfolders.', { path: { type: 'string' } }, []),
    def('write_file', 'Create or overwrite a text file (folders are created). The user approves it first.',
      { path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']),
    def('edit_file', 'Replace one exact piece of text in a file with new text. old_text must appear exactly once. The user approves it first.',
      { path: { type: 'string' }, old_text: { type: 'string' }, new_text: { type: 'string' } }, ['path', 'old_text', 'new_text']),
    BROWSER_TOOL_DEF,
  ];
}

const tail = (s: string, n: number) => (s.length > n ? `…(${s.length - n} characters cut)…\n${s.slice(-n)}` : s);

function runCommand(cfg: SystemToolsConfig, args: Record<string, any>): Promise<unknown> {
  const command = String(args.command ?? '').trim();
  if (!command) return Promise.resolve({ error: 'empty command' });
  const cwd = args.cwd ? path.resolve(cfg.workDir, String(args.cwd)) : cfg.workDir;
  const seconds = Math.min(Math.max(Number(args.timeout_seconds) || 120, 1), 900);
  return new Promise((resolve) => {
    const child = isWin
      ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { cwd, windowsHide: true })
      : spawn('bash', ['-c', command], { cwd });
    let out = '';
    const add = (d: Buffer) => { out = (out + d.toString()).slice(-OUTPUT_CHARS * 2); };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, seconds * 1000);
    child.on('error', (err) => { clearTimeout(timer); resolve({ error: err.message }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exit_code: code, output: tail(out.trim(), OUTPUT_CHARS), ...(timedOut ? { timed_out_after_seconds: seconds } : {}) });
    });
  });
}

/** Runs one tool. Errors come back as { error } for the model to read, never thrown. */
export async function runSystemTool(cfg: SystemToolsConfig, tool: string, args: Record<string, any>): Promise<unknown> {
  const p = (v: unknown) => path.resolve(cfg.workDir, String(v ?? '.'));
  try {
    switch (tool) {
      case 'run_command': return await runCommand(cfg, args);
      case 'browser': return await runBrowser(cfg.home ?? cfg.workDir, args);
      case 'read_file': {
        const file = p(args.path);
        const st = fs.statSync(file);
        if (st.isDirectory()) return { error: `${file} is a folder; use list_dir` };
        const buf = Buffer.alloc(Math.min(st.size, READ_BYTES));
        const fd = fs.openSync(file, 'r');
        try { fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); }
        let lines = buf.toString('utf8').split('\n');
        const offset = Math.max(Number(args.offset) || 0, 0);
        const limit = Number(args.limit) > 0 ? Number(args.limit) : 2000;
        const total = lines.length;
        lines = lines.slice(offset, offset + limit);
        return { path: file, size: st.size, lines: `${offset + 1}-${offset + lines.length} of ${total}${st.size > READ_BYTES ? '+ (file is bigger than what was read)' : ''}`, content: tail(lines.join('\n'), OUTPUT_CHARS * 2) };
      }
      case 'list_dir': {
        const dir = p(args.path);
        const entries = fs.readdirSync(dir, { withFileTypes: true }).slice(0, 300).map((e) => {
          if (e.isDirectory()) return `${e.name}/`;
          let size = '';
          try { size = ` (${fs.statSync(path.join(dir, e.name)).size} bytes)`; } catch { /* unreadable */ }
          return `${e.name}${size}`;
        });
        return { path: dir, entries };
      }
      case 'write_file': {
        const file = p(args.path);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, String(args.content ?? ''));
        return { ok: true, path: file, bytes: Buffer.byteLength(String(args.content ?? '')) };
      }
      case 'edit_file': {
        const file = p(args.path);
        const text = fs.readFileSync(file, 'utf8');
        const old = String(args.old_text ?? '');
        const n = old ? text.split(old).length - 1 : 0;
        if (n !== 1) return { error: `old_text must appear exactly once in ${file}; found ${n}` };
        fs.writeFileSync(file, text.replace(old, () => String(args.new_text ?? '')));
        return { ok: true, path: file };
      }
      default: return { error: `unknown tool '${tool}'` };
    }
  } catch (err) {
    return { error: (err as Error).message };
  }
}
