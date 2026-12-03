/**
 * @file activity.ts
 * @description What a node reports about its machine so the hub can decide
 * whether it's safe to take the machine over: GPU use, network traffic and CPU
 * load (sampled and averaged over the last minute, so a busy moment isn't
 * missed and a download or copy counts as work) and how long since the user
 * last touched keyboard or mouse. Works from a background service too (the PC often boots into a
 * system unattended): nobody logged in counts as idle. `null` means "can't
 * tell"; the hub then asks instead of guessing.
 */

import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';

export interface GpuSample { util: number; memUsedMB: number; memTotalMB: number }
export interface Activity {
  gpu: { util: number; utilAvg: number; memUsedMB: number; memTotalMB: number } | null;
  /** Network traffic in KB/s, averaged over the last minute (downloads, copies, sync). */
  net?: { rxKBps: number; txKBps: number } | null;
  /** CPU use in %, last sample and the last minute's average. */
  cpu?: { util: number; utilAvg: number } | null;
  userIdleSeconds: number | null;
  sampledAt: number;
}

/** Total bytes received and sent on all network interfaces except loopback, or null. */
export async function netBytes(): Promise<{ rx: number; tx: number } | null> {
  if (process.platform === 'linux') {
    try { return parseProcNetDev(fs.readFileSync('/proc/net/dev', 'utf8')); } catch { return null; }
  }
  if (process.platform === 'win32') {
    const out = await run('netstat', ['-e'], 8000);
    return out ? parseNetstatE(out) : null;
  }
  return null;
}

/** /proc/net/dev → summed rx/tx bytes, loopback left out. */
export function parseProcNetDev(text: string): { rx: number; tx: number } | null {
  let rx = 0, tx = 0, seen = false;
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*([^:\s]+):\s*(\d+)(?:\s+\d+){7}\s+(\d+)/);
    if (!m || m[1] === 'lo') continue;
    rx += Number(m[2]); tx += Number(m[3]); seen = true;
  }
  return seen ? { rx, tx } : null;
}

/** Windows `netstat -e` → the "Bytes" row (received, sent). */
export function parseNetstatE(text: string): { rx: number; tx: number } | null {
  const m = text.match(/^\s*Bytes\s+(\d+)\s+(\d+)\s*$/im);
  return m ? { rx: Number(m[1]), tx: Number(m[2]) } : null;
}

function cpuTimes(): { idle: number; total: number } {
  let idle = 0, total = 0;
  for (const c of os.cpus()) {
    const t = c.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

interface RunResult { code: number; stdout: string; stderr: string }

function exec(cmd: string, args: string[], timeoutMs = 4000, env?: NodeJS.ProcessEnv): Promise<RunResult | null> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, env: env ?? process.env }, (err, stdout, stderr) => {
      const e = err as (NodeJS.ErrnoException & { code?: number | string }) | null;
      if (e && typeof e.code !== 'number') return resolve(null); // not installed / timed out
      resolve({ code: e ? Number(e.code) : 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

async function run(cmd: string, args: string[], timeoutMs = 4000): Promise<string | null> {
  const r = await exec(cmd, args, timeoutMs);
  return r && r.code === 0 ? r.stdout : null;
}

/** Idle time reported when nobody is logged in at the machine at all. */
export const NOBODY_IDLE_SECONDS = 30 * 86400;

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

/**
 * Parses `quser` (Windows "query user"). Returns the smallest idle time among
 * active sessions, NOBODY_IDLE_SECONDS when no session is active, or null if
 * the output isn't recognised. Idle column: "none" or "." (under a minute),
 * minutes ("5"), hours:minutes ("1:05"), days+hours:minutes ("2+03:04").
 */
export function parseQuser(out: string): number | null {
  if (/no user exists/i.test(out)) return NOBODY_IDLE_SECONDS;
  const lines = out.split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length || !/USERNAME/i.test(lines[0])) return null;
  let best: number | null = null;
  let sawSession = false;
  for (const line of lines.slice(1)) {
    // Disconnected sessions have no SESSIONNAME, so match from the right.
    const m = line.match(/\s(\d+)\s+(Active|Disc|Conn\w*|Listen|Down|Idle)\s+(\S+)\s+\S+\s+\S+(?:\s+\S+)?\s*$/i);
    if (!m) continue;
    sawSession = true;
    if (!/^Active$/i.test(m[2])) continue;
    const idle = parseQuserIdle(m[3]);
    if (idle === null) continue;
    best = best === null ? idle : Math.min(best, idle);
  }
  if (best !== null) return best;
  return sawSession ? NOBODY_IDLE_SECONDS : null;
}

function parseQuserIdle(v: string): number | null {
  if (v === '.' || /^none$/i.test(v)) return 0;
  const m = v.match(/^(?:(\d+)\+)?(?:(\d+):)?(\d+)$/);
  if (!m) return null;
  return ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3])) * 60;
}

export interface LinuxSession { id: string; type: string; active: boolean; remote: boolean; display?: string; idleHint?: boolean; idleSinceUs?: number; /** 'user', or 'greeter' / 'lock-screen' / 'background' / 'manager' */ class?: string }

/** A person's desktop at this machine (not SSH, not the login screen). */
const isDesk = (s: LinuxSession) => (s.type === 'x11' || s.type === 'wayland') && !s.remote && s.active && (!s.class || s.class === 'user');

/** `loginctl show-session ID -p …` output → session fields. */
export function parseLoginctlShow(id: string, out: string): LinuxSession {
  const kv = Object.fromEntries(out.split('\n').map((l) => l.split('=')).filter((p) => p.length >= 2).map(([k, ...v]) => [k, v.join('=')]));
  return {
    id, type: kv.Type ?? '', active: kv.Active === 'yes', remote: kv.Remote === 'yes', display: kv.Display || undefined,
    idleHint: kv.IdleHint === undefined ? undefined : kv.IdleHint === 'yes',
    idleSinceUs: kv.IdleSinceHint ? Number(kv.IdleSinceHint) : undefined,
    class: kv.Class || undefined,
  };
}

/** Parses `gdbus call … GetIdletime` output, e.g. "(uint64 326903,)", to milliseconds. */
export function parseMutterIdle(out: string | null): number | null {
  const m = out?.match(/uint64\s+(\d+)/);
  return m ? Number(m[1]) : null;
}

/**
 * Decides idle seconds from the local graphical sessions. `xprintidleMs` is
 * the desktop's own reading (xprintidle or GNOME's idle monitor) when available (most reliable).
 */
export function linuxIdleFrom(sessions: LinuxSession[], xprintidleMs: number | null, nowMs: number): number | null {
  const desk = sessions.filter(isDesk);
  if (!desk.length) return NOBODY_IDLE_SECONDS;
  if (xprintidleMs !== null) return Math.floor(xprintidleMs / 1000);
  const s = desk[0];
  if (s.idleHint === true && s.idleSinceUs) return Math.max(0, Math.floor((nowMs * 1000 - s.idleSinceUs) / 1e6));
  // IdleHint=no is only trustworthy if the desktop has ever set it.
  if (s.idleHint === false && s.idleSinceUs) return 0;
  return null;
}

async function linuxIdleSeconds(): Promise<number | null> {
  const list = await run('loginctl', ['list-sessions', '--no-legend']);
  if (list === null) {
    const x = await run('xprintidle', []);
    return x && Number.isFinite(Number(x.trim())) ? Math.floor(Number(x.trim()) / 1000) : null;
  }
  const ids = list.split('\n').map((l) => l.trim().split(/\s+/)[0]).filter(Boolean);
  const sessions = await Promise.all(ids.map(async (id) => {
    const out = await run('loginctl', ['show-session', id, '-p', 'Type', '-p', 'Active', '-p', 'Remote', '-p', 'Display', '-p', 'IdleHint', '-p', 'IdleSinceHint', '-p', 'Class']);
    return parseLoginctlShow(id, out ?? '');
  }));
  const desk = sessions.find(isDesk);
  let xMs: number | null = null;
  if (desk) {
    // Works when Noxio runs as the desktop user (uses ~/.Xauthority).
    const r = await exec('xprintidle', [], 4000, { ...process.env, DISPLAY: process.env.DISPLAY || desk.display || ':0' });
    if (r && r.code === 0 && Number.isFinite(Number(r.stdout.trim()))) xMs = Number(r.stdout.trim());
    // GNOME (X11 or Wayland): Mutter's own idle monitor. The logind IdleHint only
    // flips after the screen-blank delay, so it reads "active" for the first minutes away.
    if (xMs === null) xMs = parseMutterIdle(await run('gdbus', ['call', '--session', '--dest', 'org.gnome.Mutter.IdleMonitor',
      '--object-path', '/org/gnome/Mutter/IdleMonitor/Core', '--method', 'org.gnome.Mutter.IdleMonitor.GetIdletime']));
  }
  return linuxIdleFrom(sessions, xMs, Date.now());
}

async function windowsIdleSeconds(): Promise<number | null> {
  // Inside the user's desktop session the input timer is exact.
  if (process.env.SESSIONNAME === 'Console') {
    const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WIN_IDLE_PS], 8000);
    const ms = Number(out?.trim());
    if (out && Number.isFinite(ms) && ms >= 0) return Math.floor(ms / 1000);
  }
  // From a service or scheduled task (no desktop session): ask Windows who is logged in.
  // quser exits 1 when nobody is, so read its output either way.
  const r = await exec('quser', [], 8000);
  if (!r) return null;
  return parseQuser(`${r.stdout}\n${r.stderr}`);
}

async function userIdleSeconds(): Promise<number | null> {
  if (process.platform === 'win32') return windowsIdleSeconds();
  if (process.platform === 'linux') return linuxIdleSeconds();
  return null;
}

/** Samples every `everyMs` and keeps the last minute of GPU, network and CPU readings. */
export class ActivityMonitor {
  private samples: GpuSample[] = [];
  private net: { rx: number; tx: number }[] = [];
  private cpu: number[] = [];
  private lastNet?: { rx: number; tx: number; at: number };
  private lastCpu?: { idle: number; total: number };
  private idle: number | null = null;
  private at = 0;
  private timer?: NodeJS.Timeout;

  constructor(private everyMs = 10_000) {}

  start(): void {
    if (this.timer) return;
    const tick = async () => {
      const [g, idle, nb] = await Promise.all([sampleGpu(), userIdleSeconds(), netBytes()]);
      const now = Date.now();
      if (g) this.samples = [...this.samples.slice(-5), g];
      if (nb) {
        const p = this.lastNet;
        // Counters can reset (adapter replugged): skip that sample.
        if (p && nb.rx >= p.rx && nb.tx >= p.tx && now > p.at) {
          const secs = (now - p.at) / 1000;
          this.net = [...this.net.slice(-5), { rx: (nb.rx - p.rx) / 1024 / secs, tx: (nb.tx - p.tx) / 1024 / secs }];
        }
        this.lastNet = { ...nb, at: now };
      }
      const ct = cpuTimes();
      if (this.lastCpu && ct.total > this.lastCpu.total) {
        this.cpu = [...this.cpu.slice(-5), 100 * (1 - (ct.idle - this.lastCpu.idle) / (ct.total - this.lastCpu.total))];
      }
      this.lastCpu = ct;
      this.idle = idle;
      this.at = now;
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
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    return {
      gpu: last ? { util: last.util, utilAvg: Math.round(avg), memUsedMB: last.memUsedMB, memTotalMB: last.memTotalMB } : null,
      net: this.net.length ? { rxKBps: Math.round(mean(this.net.map((x) => x.rx))), txKBps: Math.round(mean(this.net.map((x) => x.tx))) } : null,
      cpu: this.cpu.length ? { util: Math.round(this.cpu[this.cpu.length - 1]), utilAvg: Math.round(mean(this.cpu)) } : null,
      userIdleSeconds: this.idle,
      sampledAt: this.at,
    };
  }
}
