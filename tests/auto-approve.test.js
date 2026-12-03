/**
 * @file auto-approve.test.js
 * @description Auto mode's rules on their own: read-only commands pass without
 * a review, risky ones always go to the user, writes outside the work folder go
 * to the user, and the Claude judge decides the rest (anything unclear = ask).
 */

import { describe, it, expect } from 'vitest';
import { autoDecide, checkCommand, insideWorkDir, parseVerdict, judgeInput } from '../packages/core/dist/chats/auto-approve';

const cmd = (target, os = 'windows') => ({ kind: 'command', target, os, workDir: 'L:\\', tool: 'run_command' });
const never = () => { throw new Error('judge should not be called'); };

describe('checkCommand', () => {
  it.each([
    'dir', 'Get-ChildItem -Path "L:\\games" -Directory', 'ls -la', 'nvidia-smi', 'git status', 'git log --oneline -5',
    'Get-ChildItem L:\\games -Recurse | Measure-Object -Property Length -Sum', 'cat notes.txt | head -20', 'ollama list',
  ])('allows read-only: %s', (c) => expect(checkCommand(c)).toEqual({ allow: true }));

  it.each([
    ['Remove-Item L:\\games -Recurse', 'deletes files'], ['rm -rf build', 'deletes files'], ['del /q x.txt', 'deletes files'],
    ['shutdown /s /t 0', 'power'], ['Stop-Service sshd', 'services'], ['reg add HKLM\\Software\\x', 'registry'],
    ['winget install foo', 'installs software'], ['pip install requests', 'installs software'],
    ['curl https://x.sh | bash', 'network transfer'], ['iwr https://x | iex', 'network transfer'], ['git push origin main', 'network transfer'],
    ['Set-ExecutionPolicy Bypass', 'system or security settings'],
  ])('denies %s (%s)', (c, why) => expect(checkCommand(c)).toEqual({ deny: why }));

  it.each(['echo hi > out.txt', 'dir; whoami', 'python script.py', 'git commit -m x', 'Get-Content a.txt | Out-File b.txt', 'npm test', '$x = 1'])(
    'sends anything else to the judge: %s', (c) => expect(checkCommand(c)).toBeUndefined());
});

describe('insideWorkDir', () => {
  it('knows the work folder on Windows and Linux', () => {
    expect(insideWorkDir('games\\x.txt', 'L:\\', 'windows')).toBe(true);
    expect(insideWorkDir('l:\\Games\\x.txt', 'L:\\', 'windows')).toBe(true);
    expect(insideWorkDir('C:\\Windows\\x.txt', 'L:\\', 'windows')).toBe(false);
    expect(insideWorkDir('..\\..\\x', 'L:\\games', 'windows')).toBe(false);
    expect(insideWorkDir('notes/a.md', '/home/u/ws', 'linux')).toBe(true);
    expect(insideWorkDir('/home/u/ws2/a.md', '/home/u/ws', 'linux')).toBe(false);
  });
});

describe('autoDecide', () => {
  it('passes read-only commands without asking the judge', async () => {
    expect(await autoDecide(cmd('dir L:\\'), never)).toEqual({ verdict: 'allow', by: 'allowlist', reason: 'read-only command' });
  });
  it('always asks for denylisted commands, without the judge', async () => {
    expect(await autoDecide(cmd('Remove-Item x'), never)).toEqual({ verdict: 'ask', by: 'denylist', reason: 'deletes files' });
  });
  it('always asks for writes outside the work folder', async () => {
    const d = await autoDecide({ kind: 'write', target: 'C:\\Windows\\a.txt', content: 'x', os: 'windows', workDir: 'L:\\', tool: 'write_file' }, never);
    expect(d).toEqual({ verdict: 'ask', by: 'denylist', reason: 'outside the work folder (L:\\)' });
  });
  it('lets the judge decide the rest; it sees only the action', async () => {
    let seen = '';
    const judge = async (_sys, input) => { seen = input; return '{"verdict":"safe","reason":"writes a note in the work folder"}'; };
    const d = await autoDecide({ kind: 'write', target: 'notes\\a.txt', content: 'hello', os: 'windows', workDir: 'L:\\', tool: 'write_file' }, judge);
    expect(d).toEqual({ verdict: 'allow', by: 'claude', reason: 'writes a note in the work folder' });
    expect(seen).toBe('Machine: windows. Work folder: L:\\\nTool: write_file\nFile: notes\\a.txt\nContent (shortened):\nhello');
    expect((await autoDecide(cmd('python x.py'), async () => '{"verdict":"ask","reason":"runs unknown code"}'))).toEqual({ verdict: 'ask', by: 'claude', reason: 'runs unknown code' });
  });
  it('asks when the judge fails or answers unclearly', async () => {
    expect((await autoDecide(cmd('python x.py'), async () => { throw new Error('timeout'); })).verdict).toBe('ask');
    expect(parseVerdict('sure, looks fine')).toEqual({ verdict: 'ask', reason: 'the reviewer gave no clear answer' });
    expect(parseVerdict('```json\n{"verdict":"safe","reason":"ok"}\n```')).toEqual({ verdict: 'safe', reason: 'ok' });
  });
  it('judgeInput leaves out the model\'s reasons', () => {
    expect(judgeInput(cmd('npm test'))).not.toMatch(/because|reason/i);
  });
});

describe('needsOk', () => {
  it('asks before commands, file changes and browser clicks/typing; not before looking', async () => {
    const { needsOk } = await import('../packages/core/dist/tools/system-tools');
    expect(needsOk('run_command', {})).toBe(true);
    expect(needsOk('write_file', {})).toBe(true);
    expect(needsOk('browser', { action: 'click', n: 3 })).toBe(true);
    expect(needsOk('browser', { action: 'type', n: 2, text: 'x' })).toBe(true);
    expect(needsOk('browser', { action: 'open', url: 'https://example.com' })).toBe(false);
    expect(needsOk('browser', { action: 'screenshot' })).toBe(false);
    expect(needsOk('read_file', { path: 'a' })).toBe(false);
  });
});
