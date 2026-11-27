/**
 * @file activity.ts
 * @description What a node reports about its machine so the hub can decide
 * whether it's safe to take the machine over: GPU use (sampled, so a busy
 * moment isn't missed) and how long since the user last touched keyboard or
 * mouse. `null` idle time means "can't tell" (e.g. Noxio running as a service
 * outside the user's session); the hub then asks instead of guessing.
 */

import { execFile } from 'child_process';

export interface GpuSample { util: number; memUsedMB: number; memTotalMB: number }
export interface Activity {
  gpu: { util: number; utilAvg: number; memUsedMB: number; memTotalMB: number } | null;
  userIdleSeconds: number | null;
  sampledAt: number;
}

function run(cmd: string, args: string[], timeoutMs = 4000): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout) => resolve(err ? null : String(stdout)));
  });
}

async function sampleGpu(): Promise<GpuSample | null> {
  const out = await run('nvidia-smi', ['--query-gpu=utilization.gpu,memory.used,memory.total', '--format=csv,noheader,nounits']);
  if (!out) return null;
  const rows = out.trim().split('\n').map((l) => l.split(',').map((x) => Number(x.trim())));
  if (!rows.length || rows[0].some((n) => Number.isNaN(n))) return null;
  // The busiest GPU decides.
  const [util, memUsedMB, memTotalMB] = rows.reduce((a, b) => (b[0] > a[0] ? b : a));
  return { util, memUsedMB, memTotalMB };
}

const WIN_IDLE_PS = `Add-Type @'
using System; using System.Runtime.InteropServices;
public static class NxIdle { [StructLayout(LayoutKind.Sequential)] struct L { public uint s; public uint t; }
[DllImport("user32.dll")] static extern bool GetLastInputInfo(ref L l);
public static uint Ms() { L l = new L(); l.s = 8; GetLastInputInfo(ref l); return (uint)Environment.TickCount - l.t; } }
'@; [NxIdle]::Ms()`;

async function userIdleSeconds(): Promise<number | null> {
  if (process.platform === 'win32') {
    const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WIN_IDLE_PS], 8000);
    // Only meaningful when Noxio runs inside the user's desktop session (start it at logon,
    // not as a Windows service). Not yet verified on the PC.
    const ms = Number(out?.trim());
    return out && Number.isFinite(ms) && ms >= 0 ? Math.floor(ms / 1000) : null;
  }
  if (process.platform === 'linux') {
    const x = await run('xprintidle', []);
    if (x && Number.isFinite(Number(x.trim()))) return Math.floor(Number(x.trim()) / 1000);
    // Fallback: the login session's idle hint (set by most desktops' screen lockers).
    const sid = process.env.XDG_SESSION_ID;
    if (sid) {
      const out = await run('loginctl', ['show-session', sid, '-p', 'IdleHint', '-p', 'IdleSinceHint']);
      const hint = out?.match(/IdleHint=(yes|no)/)?.[1];
      const since = Number(out?.match(/IdleSinceHint=(\d+)/)?.[1]);
      if (hint === 'no') return 0;
      if (hint === 'yes' && since > 0) return Math.floor((Date.now() * 1000 - since) / 1e6);
    }
    return null;
  }
  return null;
}

/** Samples every `everyMs` and keeps the last minute of GPU readings. */
export class ActivityMonitor {
  private samples: GpuSample[] = [];
  private idle: number | null = null;
  private at = 0;
  private timer?: NodeJS.Timeout;

  constructor(private everyMs = 10_000) {}

  start(): void {
    if (this.timer) return;
    const tick = async () => {
      const [g, idle] = await Promise.all([sampleGpu(), userIdleSeconds()]);
      if (g) this.samples = [...this.samples.slice(-5), g];
      this.idle = idle;
      this.at = Date.now();
    };
    void tick();
    this.timer = setInterval(() => void tick(), this.everyMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  current(): Activity {
    const last = this.samples[this.samples.length - 1];
    const avg = this.samples.length ? this.samples.reduce((s, x) => s + x.util, 0) / this.samples.length : 0;
    return {
      gpu: last ? { util: last.util, utilAvg: Math.round(avg), memUsedMB: last.memUsedMB, memTotalMB: last.memTotalMB } : null,
      userIdleSeconds: this.idle,
      sampledAt: this.at,
    };
  }
}
