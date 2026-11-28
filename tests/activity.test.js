/**
 * @file activity.test.js
 * @description Parsing "is the user at this machine?" from quser (Windows)
 * and loginctl/xprintidle (Linux), including the unattended case: a PC that
 * booted into a system with nobody logged in counts as idle.
 */

import { describe, it, expect } from 'vitest';
import { parseQuser, parseLoginctlShow, linuxIdleFrom, parseMutterIdle, NOBODY_IDLE_SECONDS } from '../packages/core/dist/nodes/activity';

const HEAD = ' USERNAME              SESSIONNAME        ID  STATE   IDLE TIME  LOGON TIME';

describe('parseQuser', () => {
  it('reads an active console session', () => {
    expect(parseQuser(`${HEAD}\n>user01                console             1  Active      none   11/27/2026 9:01 AM`)).toBe(0);
    expect(parseQuser(`${HEAD}\n>user01                console             1  Active         .   11/27/2026 9:01 AM`)).toBe(0);
    expect(parseQuser(`${HEAD}\n>user01                console             1  Active        12   11/27/2026 9:01 AM`)).toBe(720);
    expect(parseQuser(`${HEAD}\n>user01                console             1  Active      1:05   11/27/2026 9:01 AM`)).toBe(3900);
    expect(parseQuser(`${HEAD}\n>user01                console             1  Active   2+03:04   11/25/2026 9:01 AM`)).toBe(((2 * 24 + 3) * 60 + 4) * 60);
  });

  it('ignores disconnected sessions (no SESSIONNAME column)', () => {
    const out = `${HEAD}\n user01                                    2  Disc         5:00  11/27/2026 9:01 AM`;
    expect(parseQuser(out)).toBe(NOBODY_IDLE_SECONDS);
  });

  it('takes the most recently used of several active sessions', () => {
    const out = `${HEAD}\n user01                console             1  Active        30   11/27/2026 9:01 AM\n>admin                 rdp-tcp#3           2  Active         2   11/27/2026 9:30 AM`;
    expect(parseQuser(out)).toBe(120);
  });

  it('counts "nobody logged in" as idle', () => {
    expect(parseQuser('No User exists for *')).toBe(NOBODY_IDLE_SECONDS);
  });

  it("returns null for output it doesn't understand", () => {
    expect(parseQuser("'quser' is not recognized as an internal or external command")).toBeNull();
  });
});

describe('Linux sessions', () => {
  const now = 1_800_000_000_000;
  const desk = (over = {}) => ({ id: '2', type: 'x11', active: true, remote: false, display: ':0', ...over });

  it('parses loginctl show-session output', () => {
    const s = parseLoginctlShow('2', 'Type=x11\nActive=yes\nRemote=no\nDisplay=:0\nIdleHint=yes\nIdleSinceHint=1799999400000000\n');
    expect(s).toMatchObject({ type: 'x11', active: true, remote: false, display: ':0', idleHint: true, idleSinceUs: 1799999400000000 });
  });

  it('nobody at the desktop (only ssh/tty sessions) counts as idle', () => {
    expect(linuxIdleFrom([{ id: '5', type: 'tty', active: true, remote: true }], null, now)).toBe(NOBODY_IDLE_SECONDS);
    expect(linuxIdleFrom([], null, now)).toBe(NOBODY_IDLE_SECONDS);
  });

  it('the login screen (GDM greeter) is not a person', () => {
    const greeter = parseLoginctlShow('c1', 'Type=x11\nActive=yes\nRemote=no\nClass=greeter\nIdleHint=yes\nIdleSinceHint=1795848590802855\n');
    expect(greeter.class).toBe('greeter');
    expect(linuxIdleFrom([greeter, { id: '23', type: 'tty', active: true, remote: true, class: 'user' }], null, now)).toBe(NOBODY_IDLE_SECONDS);
    expect(linuxIdleFrom([desk({ class: 'user' })], 5000, now)).toBe(5);
  });

  it('prefers xprintidle when it works', () => {
    expect(linuxIdleFrom([desk()], 42_000, now)).toBe(42);
  });

  it("reads GNOME's idle monitor", () => {
    expect(parseMutterIdle('(uint64 326903,)\n')).toBe(326903);
    expect(parseMutterIdle('Error: GDBus.Error:org.freedesktop.DBus.Error.ServiceUnknown')).toBeNull();
    expect(parseMutterIdle(null)).toBeNull();
  });

  it('falls back to the idle hint', () => {
    expect(linuxIdleFrom([desk({ idleHint: true, idleSinceUs: (now - 600_000) * 1000 })], null, now)).toBe(600);
    expect(linuxIdleFrom([desk({ idleHint: false, idleSinceUs: (now - 600_000) * 1000 })], null, now)).toBe(0);
  });

  it("can't tell when the desktop never sets the idle hint", () => {
    expect(linuxIdleFrom([desk({ idleHint: false, idleSinceUs: 0 })], null, now)).toBeNull();
  });
});
