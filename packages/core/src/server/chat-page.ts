/**
 * @file chat-page.ts
 * @description The chat page at GET /chat: talk to the orchestrator ('noxio')
 * or any model this hub can reach, from a phone or another computer. One
 * self-contained page like /ui. The page is public; the chat calls need the
 * token, read once from `#token=…` and kept in localStorage (shared with /ui).
 * Conversations are kept in this browser's localStorage only. The 📎 button
 * uploads a file to the hub (POST /v1/uploads) and adds its path to the
 * message, so the orchestrator's tools can use it (e.g. a .torrent file).
 */

export const CHAT_HTML = /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">
<meta name="theme-color" content="#141413">
<title>Noxio chat</title>
<style>
:root { --bg:#f6f6f4; --card:#fff; --ink:#1b1b1a; --dim:#6b6b66; --line:#e3e2dd; --acc:#3d5afe; --me:#e8ebff; --chip:#efeee9; --bad:#b3261e; }
@media (prefers-color-scheme: dark) { :root { --bg:#141413; --card:#1d1d1b; --ink:#ecebe6; --dim:#9a9a93; --line:#2e2e2b; --acc:#8c9eff; --me:#262b45; --chip:#2a2a27; --bad:#ff8a80; } }
* { box-sizing:border-box; }
html, body { height:100%; }
body { margin:0; background:var(--bg); color:var(--ink); font:15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; display:flex; flex-direction:column; }
header { display:flex; gap:8px; align-items:center; padding:10px 16px; border-bottom:1px solid var(--line); background:var(--card); padding-top:max(10px, env(safe-area-inset-top)); }
header b { font-size:16px; }
select, button, textarea, input { font:inherit; color:var(--ink); background:var(--card); border:1px solid var(--line); border-radius:10px; }
select { padding:6px 8px; min-width:0; flex:1 1 auto; max-width:260px; }
button { padding:7px 12px; cursor:pointer; flex:0 0 auto; }
button.primary { background:var(--acc); border-color:var(--acc); color:#fff; }
a { color:var(--acc); }
#log { flex:1 1 auto; overflow-y:auto; padding:16px; display:flex; flex-direction:column; gap:12px; }
.msg { max-width:min(760px, 100%); white-space:pre-wrap; word-break:break-word; }
.msg.user { align-self:flex-end; background:var(--me); padding:8px 12px; border-radius:14px 14px 4px 14px; max-width:85%; }
.msg.assistant { align-self:flex-start; }
.msg .tools { color:var(--dim); font-size:12.5px; font-family:ui-monospace, Menlo, Consolas, monospace; border-left:2px solid var(--line); padding-left:8px; margin-bottom:6px; }
.msg .meta { color:var(--dim); font-size:12px; margin-top:4px; }
.msg.err { color:var(--bad); }
pre, code { font-family:ui-monospace, Menlo, Consolas, monospace; font-size:13px; }
pre { background:var(--chip); padding:10px; border-radius:8px; overflow-x:auto; white-space:pre; margin:6px 0; }
code { background:var(--chip); padding:0 4px; border-radius:4px; }
pre code { background:none; padding:0; }
form { display:flex; gap:8px; padding:10px 16px; border-top:1px solid var(--line); background:var(--card); padding-bottom:max(10px, env(safe-area-inset-bottom)); }
textarea { flex:1 1 auto; resize:none; padding:9px 12px; max-height:40vh; min-height:42px; }
.empty { margin:auto; color:var(--dim); text-align:center; max-width:420px; }
#login { margin:auto; padding:16px; max-width:460px; width:100%; }
#login input { width:100%; padding:9px 12px; margin:8px 0; }
#drawer { position:fixed; inset:0; background:rgba(0,0,0,.4); display:none; }
#drawer.open { display:block; }
#drawer > div { background:var(--card); width:min(320px, 85vw); height:100%; overflow-y:auto; padding:16px; padding-top:max(16px, env(safe-area-inset-top)); }
#drawer .c { padding:8px 10px; border-radius:8px; cursor:pointer; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
#drawer .c.on { background:var(--chip); }
</style>
</head>
<body>
<header>
  <button id="menu" aria-label="Conversations">☰</button>
  <b>Noxio</b>
  <select id="model" aria-label="Model"><option value="noxio">noxio (orchestrator)</option></select>
  <button id="new" aria-label="New chat">＋</button>
</header>
<div id="login" hidden>
  <p>Paste the hub's token (on the G14: <code>noxio token</code>), or open the link that <code>noxio ui</code> prints.</p>
  <input id="tok" type="password" placeholder="token" autocomplete="off">
  <button class="primary" id="save">Save</button>
</div>
<div id="log"></div>
<form id="f"><input id="file" type="file" hidden><button type="button" id="att" aria-label="Attach a file" title="Attach a file (e.g. .torrent)">📎</button><textarea id="q" rows="1" placeholder="Message" enterkeyhint="send"></textarea><button class="primary" id="go">Send</button></form>
<div id="drawer"><div><p><a href="/ui">Status page →</a></p><button id="clear" style="margin-bottom:10px">Delete all chats</button><div id="convs"></div></div></div>
<script>
(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const store = { get(k) { try { return localStorage.getItem(k); } catch { return null; } }, set(k, v) { try { localStorage.setItem(k, v); } catch {} } };
  const m = location.hash.match(/token=([^&]+)/);
  if (m) { store.set('noxio-token', decodeURIComponent(m[1])); history.replaceState(null, '', location.pathname); }
  let token = store.get('noxio-token') || '';
  let convs = []; try { convs = JSON.parse(store.get('noxio-chats') || '[]'); } catch {}
  let cur = null, busy = null;
  const saveConvs = () => store.set('noxio-chats', JSON.stringify(convs.slice(0, 50)));

  // Small, safe Markdown: code blocks, inline code, bold. Everything else stays text.
  const md = (t) => esc(t).replace(/\`\`\`[a-z0-9]*\\n?([\\s\\S]*?)(\`\`\`|$)/gi, (_, c) => '<pre><code>' + c + '</code></pre>')
    .replace(/\`([^\`\\n]+)\`/g, '<code>$1</code>').replace(/\\*\\*([^*\\n]+)\\*\\*/g, '<b>$1</b>');

  function render() {
    const log = $('log');
    if (!cur || !cur.messages.length) { log.innerHTML = '<div class="empty">Talk to the laptop. <b>noxio</b> is the orchestrator: it can answer itself, wake or switch the PC, and send work to the PC models or Claude.<br><br>Or pick a model at the top to chat with it directly.</div>'; return; }
    log.innerHTML = cur.messages.map((x) => '<div class="msg ' + x.role + (x.error ? ' err' : '') + '">' + (x.tools ? '<div class="tools">' + esc(x.tools) + '</div>' : '') + (x.role === 'assistant' ? md(x.content) : esc(x.content)) + (x.meta ? '<div class="meta">' + esc(x.meta) + '</div>' : '') + '</div>').join('');
    log.scrollTop = log.scrollHeight;
  }
  function list() {
    $('convs').innerHTML = convs.map((c) => '<div class="c' + (c === cur ? ' on' : '') + '" data-id="' + c.id + '">' + esc(c.title || 'New chat') + '</div>').join('') || '<p style="color:var(--dim)">No chats yet.</p>';
    for (const el of $('convs').querySelectorAll('.c')) el.onclick = () => { cur = convs.find((c) => c.id === el.dataset.id); $('model').value = cur.model; if (!$('model').value) $('model').value = 'noxio'; $('drawer').classList.remove('open'); render(); };
  }
  const pick = () => $('model').value || 'noxio';
  function fresh() { cur = { id: Date.now().toString(36), title: '', model: pick(), messages: [] }; render(); }

  async function send(text) {
    if (!cur) fresh();
    if (!cur.messages.length) { convs.unshift(cur); cur.title = text.slice(0, 60); cur.model = pick(); }
    cur.messages.push({ role: 'user', content: text });
    const a = { role: 'assistant', content: '', tools: '' };
    cur.messages.push(a); render();
    busy = new AbortController(); $('go').textContent = 'Stop';
    const t0 = Date.now();
    try {
      const r = await fetch('/v1/chat/completions', {
        method: 'POST', signal: busy.signal,
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ model: cur.model, stream: true, messages: cur.messages.slice(0, -1).filter((x) => !x.error).map((x) => ({ role: x.role, content: x.content })) }),
      });
      if (r.status === 401) { showLogin(); throw new Error('the token was refused'); }
      if (!r.ok) { const b = await r.json().catch(() => null); throw new Error(b?.error?.message || 'HTTP ' + r.status); }
      const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
      for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        buf += dec.decode(value, { stream: true });
        let i; while ((i = buf.indexOf('\\n')) >= 0) {
          const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim(); if (data === '[DONE]') continue;
          let c; try { c = JSON.parse(data); } catch { continue; }
          if (c.error) throw new Error(c.error.message || 'error');
          const d = c.choices?.[0]?.delta || {};
          if (d.content) a.content += d.content;
          if (d.reasoning) a.tools += d.reasoning;
          render();
        }
      }
      a.meta = cur.model + ' · ' + ((Date.now() - t0) / 1000).toFixed(1) + 's';
    } catch (e) {
      if (e.name === 'AbortError') a.meta = 'stopped';
      else { a.error = true; a.content += (a.content ? '\\n' : '') + e.message; }
    } finally {
      busy = null; $('go').textContent = 'Send'; saveConvs(); render();
    }
  }

  const showLogin = () => { $('login').hidden = false; $('log').hidden = true; $('f').hidden = true; };
  $('save').onclick = () => { token = $('tok').value.trim(); store.set('noxio-token', token); $('login').hidden = true; $('log').hidden = false; $('f').hidden = false; start(); };
  $('f').onsubmit = (e) => { e.preventDefault(); if (busy) { busy.abort(); return; } const t = $('q').value.trim(); if (!t) return; $('q').value = ''; $('q').style.height = ''; send(t); };
  $('q').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey && !('ontouchstart' in window)) { e.preventDefault(); $('f').requestSubmit(); } };
  $('q').oninput = () => { const q = $('q'); q.style.height = ''; q.style.height = q.scrollHeight + 'px'; };
  $('att').onclick = () => $('file').click();
  $('file').onchange = async () => {
    const f = $('file').files[0]; $('file').value = '';
    if (!f) return;
    const q = $('q'); const was = $('att').textContent; $('att').textContent = '…'; $('att').disabled = true;
    try {
      const r = await fetch('/v1/uploads?name=' + encodeURIComponent(f.name), { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/octet-stream' }, body: f });
      if (r.status === 401) { showLogin(); return; }
      const b = await r.json().catch(() => null);
      if (!r.ok) throw new Error(b?.error?.message || 'HTTP ' + r.status);
      q.value = (q.value.trim() ? q.value.trim() + ' ' : 'Download this: ') + '(attached file: ' + b.path + ')';
      q.oninput(); q.focus();
    } catch (e) { alert('Upload failed: ' + e.message); }
    finally { $('att').textContent = was; $('att').disabled = false; }
  };
  $('new').onclick = () => { fresh(); list(); };
  $('menu').onclick = () => { list(); $('drawer').classList.add('open'); };
  $('drawer').onclick = (e) => { if (e.target === $('drawer')) $('drawer').classList.remove('open'); };
  $('clear').onclick = () => { if (confirm('Delete all chats on this device?')) { convs = []; saveConvs(); fresh(); list(); } };
  $('model').onchange = () => { if (cur && cur.messages.length) fresh(); else if (cur) cur.model = pick(); };

  async function start() {
    if (!token) return showLogin();
    fresh();
    try {
      const r = await fetch('/v1/models', { headers: { authorization: 'Bearer ' + token } });
      if (r.status === 401) return showLogin();
      const b = await r.json();
      const ids = b.data.map((x) => x.id).filter((id) => id !== 'noxio');
      $('model').innerHTML = '<option value="noxio">noxio (orchestrator)</option>' + ids.map((id) => '<option>' + esc(id) + '</option>').join('');
    } catch {}
  }
  start();
})();
</script>
</body>
</html>`;
