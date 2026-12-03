/**
 * @file keep-awake.ts
 * @description Keeps the machine from going to sleep while Noxio has work
 * running, and lets it sleep normally otherwise. Windows' idle sleep doesn't
 * count a busy GPU or network as activity, so an unattended PC would fall
 * asleep in the middle of a job.
 *
 * - Windows: a hidden PowerShell holds SetThreadExecutionState(ES_SYSTEM_REQUIRED | ES_CONTINUOUS)
 * - Linux:   systemd-inhibit --what=sleep:idle holds a logind inhibitor
 * Both end when the helper process is killed (or Noxio exits).
 */

import { spawn, type ChildProcess } from 'child_process';

const WIN_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -Namespace Noxio -Name Power -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint f);'",
  // ES_CONTINUOUS (0x80000000) | ES_SYSTEM_REQUIRED (0x1); the display may still turn off.
  // Written in decimal: PowerShell reads 0x80000001 as a negative int32.
  'if ([Noxio.Power]::SetThreadExecutionState([uint32]2147483649) -eq 0) { exit 3 }',
  'while ($true) { Start-Sleep -Seconds 3600 }',
].join('; ');

export class KeepAwake {
  private holders = new Set<string>();
  private child?: ChildProcess;
  private warned = false;

  constructor(private log: (m: string) => void = () => {}, private platform: NodeJS.Platform = process.platform) {}

  get active(): boolean {
    return this.holders.size > 0;
  }

  /** Holds the machine awake until every `key` acquired is released. */
  acquire(key: string): void {
    this.holders.add(key);
    if (this.holders.size === 1) this.start();
  }

  release(key: string): void {
    if (!this.holders.delete(key)) return;
    if (this.holders.size === 0) this.stop();
  }

  stop(): void {
    const c = this.child;
    this.child = undefined;
    if (c && c.exitCode === null) c.kill();
  }

  private start(): void {
    if (this.child) return;
    let child: ChildProcess;
    if (this.platform === 'win32') {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WIN_SCRIPT], { windowsHide: true, stdio: 'ignore' });
    } else if (this.platform === 'linux') {
      child = spawn('systemd-inhibit', ['--what=sleep:idle', '--who=Noxio', '--why=running jobs', '--mode=block', 'sleep', 'infinity'], { stdio: ['ignore', 'ignore', 'pipe'] });
    } else {
      return;
    }
    this.child = child;
    let err = '';
    child.stderr?.on('data', (d) => { err += d; });
    child.on('error', (e) => this.fail(e.message));
    child.on('exit', (code) => {
      if (this.child === child) {
        this.child = undefined;
        if (this.holders.size) this.fail(`helper exited (${code})${err ? `: ${err.trim()}` : ''}`);
      }
    });
  }

  private fail(why: string): void {
    if (this.warned) return;
    this.warned = true;
    this.log(`keep-awake: can't stop this machine from sleeping during jobs (${why})`);
  }
}
