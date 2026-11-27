/**
 * @file power.ts
 * @description How the core turns a machine on, off or into another system.
 * The core has no idea how; plugins provide controllers (e.g. a
 * private plugin wrapping a script that sends Wake-on-LAN and reboots into a
 * chosen OS).
 */

export type PowerState = 'off' | 'booting' | 'unknown' | string; // or the id of the running system

export interface PowerController {
  id: string;
  /** Systems this machine can boot, matching node ids, e.g. ['main', 'xwin', 'xubuntu']. */
  systems: string[];
  /** Which system is running now, or 'off' / 'booting' / 'unknown'. */
  status(): Promise<PowerState>;
  /** Boots the machine into `system`. Resolves once that system is up. */
  powerOn(system: string): Promise<void>;
  /** Reboots from the running system into `system`. Resolves once it's up. */
  switchTo(system: string): Promise<void>;
  powerOff?(): Promise<void>;
}
