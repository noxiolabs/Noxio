/**
 * @file keep-awake.test.js
 * @description KeepAwake holds one helper process while any job holds it, and
 * stops it when the last one lets go.
 */

import { describe, it, expect } from 'vitest';
import { KeepAwake } from '../packages/core/dist/nodes/keep-awake';

describe('KeepAwake', () => {
  it('starts on the first holder and stops after the last', async () => {
    const k = new KeepAwake(() => {}, 'linux');
    k.acquire('a');
    k.acquire('b');
    expect(k.active).toBe(true);
    const child = k.child;
    k.release('a');
    expect(k.active).toBe(true);
    k.release('b');
    k.release('b'); // releasing twice is harmless
    expect(k.active).toBe(false);
    expect(k.child).toBeUndefined();
    if (child) await new Promise((r) => (child.exitCode !== null || child.signalCode ? r() : child.once('exit', r)));
  });

  it('does nothing on platforms it does not know', () => {
    const k = new KeepAwake(() => {}, 'aix');
    k.acquire('x');
    expect(k.active).toBe(true);
    expect(k.child).toBeUndefined();
    k.release('x');
  });
});
