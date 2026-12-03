/**
 * @file auto-approve.ts
 * @description "Auto" mode for the chat page: decides whether an action that
 * normally waits for the user's Approve can run by itself. In order:
 *   1. allowlist: plainly read-only commands → run at once (no AI call);
 *   2. denylist: deleting, power, registry, services, installs, network
 *      transfers, running downloaded code, writes outside the work folder →
 *      always ask the user;
 *   3. anything else → a Claude judge (Haiku, no tools) that sees only the
 *      action itself and the work folder, never the model's reasons, and must
 *      answer {"verdict":"safe"|"ask","reason"}. Errors and timeouts → ask.
 * The same rules serve PC models (run_command / write_file / edit_file) and
 * Claude agent sessions (Bash / Edit / Write ...).
 */

import path from 'path';

/** An action waiting for approval, in neutral terms. */
export interface PendingAction {
  kind: 'command' | 'write' | 'edit' | 'other';
  /** The command line, or the file path for writes and edits. */
  target: string;
  /** For writes/edits: the new content or the change, shortened. */
  content?: string;
  /** Where it runs: OS and work folder (relative paths start there). */
  os: 'windows' | 'linux' | string;
  workDir: string;
  /** Which tool asked, e.g. run_command, Bash, Edit. */
  tool: string;
}

export type AutoDecision =
  | { verdict: 'allow'; by: 'allowlist' | 'claude'; reason: string }
  | { verdict: 'ask'; by: 'denylist' | 'claude' | 'error'; reason: string };

/** First words of commands that only look at things. Matched case-insensitively per pipeline segment. */
const READ_ONLY = new Set([
  'ls', 'dir', 'gci', 'get-childitem', 'cat', 'type', 'gc', 'get-content', 'pwd', 'get-location', 'tree',
  'nvidia-smi', 'get-process', 'ps', 'get-psdrive', 'get-volume', 'get-disk', 'df', 'du', 'free', 'uptime', 'uname', 'nproc', 'lscpu',
  'whoami', 'hostname', 'get-date', 'date', 'test-path', 'get-item', 'resolve-path', 'get-filehash', 'sha256sum', 'md5sum', 'file', 'stat', 'wc',
  'measure-object', 'select-object', 'sort-object', 'where-object', 'format-table', 'format-list', 'select-string', 'findstr', 'grep',
  'head', 'tail', 'sort', 'uniq', 'echo', 'write-output', 'get-command', 'where', 'which', 'get-computerinfo', 'systeminfo', 'ipconfig', 'ollama',
]);
/** For these, only the listed subcommands count as read-only. */
const READ_ONLY_SUB: Record<string, RegExp> = {
  git: /^git\s+(status|log|diff|show|branch|remote\s+-v|rev-parse|ls-files)\b/i,
  ollama: /^ollama\s+(list|ps|show)\b/i,
};

/** Always the user's call, even in Auto mode. */
const DENY: { re: RegExp; why: string }[] = [
  { re: /(^|[\s;|&(])(rm|del|erase|rd|rmdir|remove-item|ri|clear-content|clear-item|shred|unlink)(\s|$)/i, why: 'deletes files' },
  { re: /(^|[\s;|&(])(format|diskpart|mkfs|fdisk|bcdedit|efibootmgr)(\s|$)/i, why: 'disk or boot changes' },
  { re: /(^|[\s;|&(])(shutdown|restart-computer|stop-computer|reboot|poweroff|halt|logoff)(\s|$)/i, why: 'power' },
  { re: /(^|[\s;|&(])(reg(\.exe)?\s+(add|delete|import)|set-itemproperty|new-itemproperty|remove-itemproperty)\b|hk(lm|cu|cr|u):/i, why: 'registry' },
  { re: /(^|[\s;|&(])(sc(\.exe)?\s+(stop|delete|config|create)|stop-service|set-service|new-service|remove-service|restart-service|systemctl|service\s)/i, why: 'services' },
  { re: /(^|[\s;|&(])(winget|choco|scoop|msiexec|apt(-get)?|dnf|yum|snap|pip3?\s+install|npm\s+(i|install)\s+-g|install-module|install-package|add-appxpackage)\b/i, why: 'installs software' },
  { re: /(^|[\s;|&(])(invoke-webrequest|iwr|invoke-restmethod|irm|curl|wget|start-bitstransfer|scp|sftp|ftp|rsync|ssh|nc|ncat|send-mailmessage|git\s+push)\b/i, why: 'network transfer' },
  { re: /(^|[\s;|&(])(invoke-expression|iex|set-executionpolicy|add-mppreference|set-mppreference|netsh|net\s+(user|localgroup|share)|icacls|takeown|schtasks|new-scheduledtask|register-scheduledtask|crontab|chmod\s+[0-7]*7|chown|sudo|runas)\b/i, why: 'system or security settings' },
  { re: /\|\s*(bash|sh|powershell|pwsh|iex|invoke-expression|cmd)\b/i, why: 'pipes into a shell' },
];

/** Splits a command into pipeline segments; null when it uses anything but plain pipes. */
function plainPipeline(cmd: string): string[] | null {
  if (/[;&<>`]|\$\(|\|\||\r|\n/.test(cmd)) return null;
  return cmd.split('|').map((s) => s.trim()).filter(Boolean);
}

/** Step 1+2 for a command: 'allow' (read-only), a deny reason, or undefined (ask the judge). */
export function checkCommand(cmd: string): { allow: true } | { deny: string } | undefined {
  const c = cmd.trim();
  for (const d of DENY) if (d.re.test(c)) return { deny: d.why };
  const parts = plainPipeline(c);
  if (parts && parts.length && parts.every((p) => {
    const first = p.split(/\s+/)[0].toLowerCase().replace(/\.exe$/, '');
    const sub = READ_ONLY_SUB[first];
    return sub ? sub.test(p) : READ_ONLY.has(first);
  })) return { allow: true };
  return undefined;
}

/** True when `file` (relative paths start at workDir) is inside workDir. */
export function insideWorkDir(file: string, workDir: string, os: string): boolean {
  const p = os === 'windows' ? path.win32 : path.posix;
  const norm = (x: string) => (os === 'windows' ? x.toLowerCase() : x);
  const abs = norm(p.resolve(workDir, file));
  const root = norm(p.resolve(workDir));
  return abs === root || abs.startsWith(root.endsWith(p.sep) ? root : root + p.sep);
}

export const JUDGE_PROMPT = [
  'You review one action an AI assistant wants to take on the user\'s computer, for an "auto-approve" mode.',
  'Answer "safe" only if it is clearly harmless and reversible: reading or listing things, creating or editing ordinary files inside the work folder, running local programs that only compute or print.',
  'Answer "ask" if it could delete or overwrite important data, change system settings, install or run downloaded software, send data off the machine, spend money, touch credentials or secrets, or if you are unsure.',
  'You see only the action, never why it is wanted. Reply with JSON only: {"verdict": "safe" | "ask", "reason": "<under 15 words>"}',
].join('\n');

export function judgeInput(a: PendingAction): string {
  return [
    `Machine: ${a.os}. Work folder: ${a.workDir}`,
    `Tool: ${a.tool}`,
    a.kind === 'command' ? `Command:\n${a.target}` : `File: ${a.target}`,
    a.content ? `${a.kind === 'edit' ? 'Change' : 'Content'} (shortened):\n${a.content.slice(0, 1500)}` : '',
  ].filter(Boolean).join('\n');
}

/** Reads the judge's reply; anything but a clear "safe" is "ask". */
export function parseVerdict(text: string): { verdict: 'safe' | 'ask'; reason: string } {
  const m = text.match(/\{[\s\S]*\}/);
  try {
    const j = JSON.parse(m ? m[0] : text);
    const reason = String(j.reason ?? '').slice(0, 200) || 'no reason given';
    return { verdict: j.verdict === 'safe' ? 'safe' : 'ask', reason };
  } catch {
    return { verdict: 'ask', reason: 'the reviewer gave no clear answer' };
  }
}

/**
 * The full check. `judge` sends the prompt + input to the reviewer model and returns its text;
 * it should time out on its own. Never throws.
 */
export async function autoDecide(a: PendingAction, judge: (system: string, input: string) => Promise<string>): Promise<AutoDecision> {
  if (a.kind === 'command') {
    const c = checkCommand(a.target);
    if (c && 'allow' in c) return { verdict: 'allow', by: 'allowlist', reason: 'read-only command' };
    if (c && 'deny' in c) return { verdict: 'ask', by: 'denylist', reason: c.deny };
  } else if (a.kind === 'write' || a.kind === 'edit') {
    if (!insideWorkDir(a.target, a.workDir, a.os)) return { verdict: 'ask', by: 'denylist', reason: `outside the work folder (${a.workDir})` };
  }
  try {
    const v = parseVerdict(await judge(JUDGE_PROMPT, judgeInput(a)));
    return v.verdict === 'safe' ? { verdict: 'allow', by: 'claude', reason: v.reason } : { verdict: 'ask', by: 'claude', reason: v.reason };
  } catch (err) {
    return { verdict: 'ask', by: 'error', reason: `reviewer unavailable (${(err as Error).message.slice(0, 80)})` };
  }
}
