/**
 * @file web-tools.test.js
 * @description The orchestrator's web tools: private-address guard and HTML → text.
 */
import { describe, it, expect } from 'vitest';
import { isPrivateAddress, htmlToText, webTools } from '../packages/core/dist/agent/web-tools.js';

describe('web tools', () => {
  it('treats this machine, the LAN and Tailscale as private', () => {
    for (const ip of ['127.0.0.1', '10.0.0.2', '192.168.1.5', '172.20.0.1', '169.254.1.1', '100.111.51.78', '0.0.0.0', '::1', 'fd7a:115c::1', 'fe80::1', '::ffff:127.0.0.1'])
      expect(isPrivateAddress(ip), ip).toBe(true);
    for (const ip of ['1.1.1.1', '142.250.183.14', '100.128.0.1', '2606:4700::1111']) expect(isPrivateAddress(ip), ip).toBe(false);
  });

  it('read_page refuses local addresses before fetching', async () => {
    const read = webTools().find((t) => t.name === 'read_page');
    expect((await read.run({ url: 'http://127.0.0.1:11200/noxio/status' })).error).toMatch(/local network/);
    expect((await read.run({ url: 'http://localhost:6800/jsonrpc' })).error).toMatch(/local network/);
    expect((await read.run({ url: 'file:///etc/passwd' })).error).toMatch(/http/);
  });

  it('turns HTML into readable text', () => {
    const r = htmlToText('<html><head><title> Hi &amp; bye </title><style>x{}</style></head><body><nav>menu</nav><h1>Head</h1><p>One&nbsp;two</p><script>evil()</script><p>Three</p></body></html>');
    expect(r.title).toBe('Hi & bye');
    expect(r.text).toBe('Head\nOne two\nThree');
  });
});
