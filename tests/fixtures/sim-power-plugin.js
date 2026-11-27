/**
 * @file sim-power-plugin.js
 * @description Test plugin: a fake machine that runs one system at a time.
 * Each "system" is a real `noxio serve` process with its own config; booting
 * or switching starts/stops those processes, like the real PC rebooting into
 * another OS. Used to test the hub's slot scheduling without the PC.
 *
 * options: { systems: { [id]: { home: string } | null }, bootMs?: number, initial?: string, cli: string }
 *   null = a system with no Noxio on it (e.g. main while gaming)
 */

'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

module.exports = {
  name: 'sim-power',
  activate(ctx) {
    const o = ctx.options;
    const bootMs = o.bootMs ?? 1500;
    let current = o.initial ?? 'off';
    let proc = null;
    const history = [];

    const startSystem = async (id) => {
      const sys = o.systems[id];
      history.push({ t: Date.now(), event: `up:${id}` });
      if (!sys) return; // no Noxio on this system
      const log = fs.openSync(path.join(sys.home, 'serve.log'), 'a');
      proc = spawn(process.execPath, [o.cli, 'serve'], { env: { ...process.env, NOXIO_HOME: sys.home }, stdio: ['ignore', log, log] });
      const cfg = JSON.parse(fs.readFileSync(path.join(sys.home, 'config.json'), 'utf8'));
      for (let i = 0; i < 50; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${cfg.server.port}/health`);
          if (r.ok) return;
        } catch { /* not yet */ }
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`${id} did not come up`);
    };
    const stopSystem = async () => {
      history.push({ t: Date.now(), event: `down:${current}` });
      if (proc) {
        const p = proc;
        proc = null;
        await new Promise((r) => { p.once('exit', r); p.kill('SIGTERM'); setTimeout(r, 3000); });
      }
    };

    ctx.registerPowerController({
      id: 'sim',
      systems: Object.keys(o.systems),
      async status() {
        // Like `pc status`: after a hub restart, find a system that is already up.
        if (current === 'off' && !proc) {
          for (const [id, sys] of Object.entries(o.systems)) {
            if (!sys) continue;
            const cfg = JSON.parse(fs.readFileSync(path.join(sys.home, 'config.json'), 'utf8'));
            try {
              const r = await fetch(`http://127.0.0.1:${cfg.server.port}/health`);
              if (r.ok) { current = id; break; }
            } catch { /* down */ }
          }
        }
        return current;
      },
      async powerOn(system) {
        current = 'booting';
        await new Promise((r) => setTimeout(r, bootMs));
        await startSystem(system);
        current = system;
      },
      async switchTo(system) {
        await stopSystem();
        current = 'booting';
        await new Promise((r) => setTimeout(r, bootMs));
        await startSystem(system);
        current = system;
      },
      async powerOff() {
        await stopSystem();
        current = 'off';
      },
    });

    ctx.registerRoute('GET', '/history', (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ current, history }));
    });
    // Used by the test to simulate the founder rebooting the PC by hand.
    ctx.registerRoute('POST', '/kill', async (_req, res) => {
      await stopSystem();
      current = 'off';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  },
};
