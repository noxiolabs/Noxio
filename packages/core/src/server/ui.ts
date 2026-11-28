/**
 * @file ui.ts
 * @description The status page at GET /ui: machines, Claude, jobs and live
 * job output, with approve / cancel and a "new job" box. One self-contained
 * page (no build step, no external files). The page itself is public; every
 * call it makes needs the token, which it reads from `#token=…` once and keeps
 * in localStorage (`noxio ui` prints the link).
 */

export const UI_HTML = /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Noxio</title>
<style>
:root { --bg:#f6f6f4; --card:#fff; --ink:#1b1b1a; --dim:#6b6b66; --line:#e3e2dd; --ok:#1f7a4d; --warn:#a15c00; --bad:#b3261e; --acc:#3d5afe; --chip:#efeee9; }
@media (prefers-color-scheme: dark) { :root { --bg:#141413; --card:#1d1d1b; --ink:#ecebe6; --dim:#9a9a93; --line:#2e2e2b; --ok:#5cc98f; --warn:#e5a54b; --bad:#ff8a80; --acc:#8c9eff; --chip:#2a2a27; } }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--ink); font:14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width:1100px; margin:0 auto; padding:16px; }
h1 { font-size:18px; margin:0 0 12px; display:flex; gap:8px; align-items:baseline; }
h1 small { color:var(--dim); font-weight:400; font-size:13px; }
h2 { font-size:13px; text-transform:uppercase; letter-spacing:.06em; color:var(--dim); margin:20px 0 8px; font-weight:600; }
.grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(220px, 1fr)); gap:10px; }
.card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:12px; min-width:0; }
.card h3 { margin:0 0 6px; font-size:15px; display:flex; justify-content:space-between; gap:6px; }
.kv { color:var(--dim); font-size:13px; }
.dot { display:inline-block; width:8px; height:8px; border-radius:50%; margin-right:6px; background:var(--dim); vertical-align:middle; }
.dot.ok { background:var(--ok); } .dot.warn { background:var(--warn); } .dot.bad { background:var(--bad); }
.chip { display:inline-block; padding:1px 8px; border-radius:99px; background:var(--chip); font-size:12px; white-space:nowrap; }
.chip.running { color:var(--acc); } .chip.done { color:var(--ok); } .chip.failed,.chip.cancelled { color:var(--bad); }
.chip.needs-approval { color:var(--warn); font-weight:600; }
table { width:100%; border-collapse:collapse; background:var(--card); border:1px solid var(--line); border-radius:10px; overflow:hidden; }
td, th { text-align:left; padding:8px 10px; border-top:1px solid var(--line); vertical-align:top; }
th { border-top:0; color:var(--dim); font-weight:500; font-size:12px; }
tr.job { cursor:pointer; } tr.job:hover { background:var(--chip); } tr.sel { background:var(--chip); }
td.reason { color:var(--dim); font-size:13px; }
.wrap { overflow-x:auto; }
pre { white-space:pre-wrap; word-break:break-word; background:var(--card); border:1px solid var(--line); border-radius:10px; padding:12px; max-height:60vh; overflow:auto; margin:0; font:12.5px/1.5 ui-monospace, Menlo, Consolas, monospace; }
button { font:inherit; padding:6px 12px; border-radius:8px; border:1px solid var(--line); background:var(--card); color:var(--ink); cursor:pointer; }
button.primary { background:var(--acc); border-color:var(--acc); color:#fff; }
button.danger { color:var(--bad); }
input, select, textarea { font:inherit; padding:7px 9px; border-radius:8px; border:1px solid var(--line); background:var(--card); color:var(--ink); width:100%; }
textarea { min-height:70px; resize:vertical; }
.row { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
.row > * { flex:0 0 auto; }
.grow { flex:1 1 200px !important; }
.muted { color:var(--dim); }
.err { color:var(--bad); }
#detail .head { display:flex; justify-content:space-between; gap:8px; align-items:center; flex-wrap:wrap; margin-bottom:8px; }
@media (max-width:640px) { td.hide-sm, th.hide-sm { display:none; } }
</style>
</head>
<body>
<main>
  <h1>Noxio <small id="who"></small> <a href="/chat" style="margin-left:auto;font-size:14px;font-weight:400;color:var(--acc)">Chat →</a></h1>
  <div id="login" class="card" hidden>
    <p>Paste this machine's token (run <code>noxio token</code>), or open the link that <code>noxio ui</code> prints.</p>
    <div class="row"><input id="tok" class="grow" type="password" placeholder="token"><button class="primary" id="save">Save</button></div>
  </div>
  <div id="app" hidden>
    <h2>Machines</h2>
    <div class="grid" id="machines"></div>
    <h2>Jobs</h2>
    <div class="wrap"><table><thead><tr><th>Job</th><th>Status</th><th class="hide-sm">Where</th><th>Why / result</th><th class="hide-sm">Age</th></tr></thead><tbody id="jobs"></tbody></table></div>
    <section id="detail" hidden>
      <h2>Output</h2>
      <div class="head"><div id="dtitle"></div><div class="row" id="dact"></div></div>
      <pre id="out"></pre>
    </section>
    <h2>New job</h2>
    <div class="card">
      <div class="row" style="margin-bottom:8px"><select id="model" class="grow"></select><label class="row muted"><input type="checkbox" id="urgent" style="width:auto"> urgent</label></div>
      <textarea id="prompt" placeholder="Prompt"></textarea>
      <div class="row" style="margin-top:8px"><button class="primary" id="send">Queue</button><span id="sendmsg" class="muted"></span></div>
    </div>
    <p class="muted" id="foot"></p>
  </div>
</main>
<script>
(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const store = { get(k) { try { return localStorage.getItem(k); } catch { return null; } }, set(k, v) { try { localStorage.setItem(k, v); } catch {} } };
  const m = location.hash.match(/token=([^&]+)/);
  if (m) { store.set('noxio-token', decodeURIComponent(m[1])); history.replaceState(null, '', location.pathname); }
  let token = store.get('noxio-token') || '';
  let selected = null, follow = null;

  const api = async (path, init = {}) => {
    const r = await fetch(path, { ...init, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...(init.headers || {}) } });
    if (r.status === 401) { showLogin(); throw new Error('unauthorized'); }
    const body = await r.json().catch(() => null);
    if (!r.ok) throw new Error(body?.error?.message || ('HTTP ' + r.status));
    return body;
  };
  const showLogin = () => { $('login').hidden = false; $('app').hidden = true; };
  $('save').onclick = () => { token = $('tok').value.trim(); store.set('noxio-token', token); $('login').hidden = true; start(); };

  const ago = (t) => { const s = Math.round((Date.now() - t) / 1000); return s < 60 ? s + 's' : s < 3600 ? Math.round(s / 60) + 'm' : s < 86400 ? Math.round(s / 3600) + 'h' : Math.round(s / 86400) + 'd'; };
  const idle = (s) => s == null ? 'unknown' : s >= 2592000 ? 'nobody logged in' : s < 60 ? 'in use' : 'idle ' + ago(Date.now() - s * 1000);
  const gpu = (a) => a?.gpu ? a.gpu.util + '% · ' + (a.gpu.memUsedMB / 1024).toFixed(1) + '/' + (a.gpu.memTotalMB / 1024).toFixed(0) + ' GB' : 'no GPU reading';

  function machine(name, up, lines, tag) {
    return '<div class="card"><h3><span><span class="dot ' + (up === true ? 'ok' : up === 'warn' ? 'warn' : up === false ? '' : 'bad') + '"></span>' + esc(name) + '</span>' + (tag ? '<span class="chip">' + esc(tag) + '</span>' : '') + '</h3>' + lines.map((l) => '<div class="kv">' + l + '</div>').join('') + '</div>';
  }

  async function refresh() {
    const [st, jobs] = await Promise.all([api('/noxio/status'), api('/noxio/jobs?limit=40')]);
    $('who').textContent = st.nodeId + ' · v' + st.version;
    const c = st.providers?.claude;
    const cards = [machine(st.nodeId + ' (this)', true, [
      'GPU ' + gpu(st.activity), 'user ' + idle(st.activity?.userIdleSeconds),
      'jobs ' + st.jobs.running + ' running, ' + st.jobs.queued + ' queued',
      'Claude: ' + (c ? esc(c.state) + (c.until ? ' until ' + new Date(c.until).toLocaleTimeString() : '') + (c.detail ? ' · ' + esc(c.detail) : '') : 'off'),
    ])];
    const slots = st.hub?.slots || [];
    for (const s of slots) {
      cards.push(machine(s.id.toUpperCase(), s.power === 'off' ? false : s.power === 'unknown' ? null : true, [
        'running: <b>' + esc(s.power) + '</b>' + (s.transitioning ? ' (switching…)' : ''),
        s.batch ? 'batch on ' + esc(s.batch.system) + ' for ' + ago(s.batch.startedAt) : 'no batch',
        s.lastError ? '<span class="err">' + esc(s.lastError) + '</span>' : '',
      ].filter(Boolean)));
    }
    for (const n of st.hub?.nodes || []) {
      const ns = n.status;
      cards.push(machine(n.id, n.reachable ? true : false, n.reachable && ns ? [
        'GPU ' + gpu(ns.activity), 'user ' + idle(ns.activity?.userIdleSeconds),
        'jobs ' + ns.jobs.running + ' running, ' + ns.jobs.queued + ' queued',
        'Ollama: ' + esc(ns.providers?.ollama?.managed || 'external'),
      ] : ['down' + (n.lastSeen ? ' · seen ' + ago(n.lastSeen) + ' ago' : '')], n.allowUncensored ? 'uncensored ok' : 'vetted only'));
    }
    $('machines').innerHTML = cards.join('');

    $('jobs').innerHTML = jobs.data.map((j) => {
      const why = j.status === 'done' || j.status === 'failed' ? (j.error || j.note || (j.text || '').slice(0, 140)) : (j.reason || '');
      return '<tr class="job' + (j.id === selected ? ' sel' : '') + '" data-id="' + esc(j.id) + '"><td><b>' + esc(j.title || j.id) + '</b><div class="muted">' + esc(j.model) + '</div></td><td><span class="chip ' + esc(j.status) + '">' + esc(j.status) + '</span></td><td class="hide-sm">' + esc(j.node) + '</td><td class="reason">' + esc(why) + '</td><td class="hide-sm muted">' + ago(j.createdAt) + '</td></tr>';
    }).join('') || '<tr><td colspan="5" class="muted">No jobs yet.</td></tr>';
    for (const tr of document.querySelectorAll('tr.job')) tr.onclick = () => open(tr.dataset.id);
    $('foot').textContent = 'updated ' + new Date().toLocaleTimeString();
  }

  async function open(id) {
    selected = id;
    if (follow) follow.abort();
    follow = new AbortController();
    $('detail').hidden = false;
    $('out').textContent = '';
    const j = await api('/noxio/jobs/' + id);
    const acts = [];
    if (j.status === 'needs-approval') acts.push('<button class="primary" data-a="approve">Approve</button>');
    if (!['done', 'failed', 'cancelled'].includes(j.status)) acts.push('<button class="danger" data-a="cancel">Cancel</button>');
    $('dtitle').innerHTML = '<b>' + esc(j.title || j.id) + '</b> <span class="chip ' + esc(j.status) + '">' + esc(j.status) + '</span> <span class="muted">' + esc(j.id) + (j.taskResult ? ' · ' + (j.taskResult.passed ? 'passed' : 'not passed') + ' after ' + j.taskResult.attempts + ' checks' : '') + '</span>';
    $('dact').innerHTML = acts.join('');
    for (const b of $('dact').querySelectorAll('button')) b.onclick = async () => { try { await api('/noxio/jobs/' + id + '/' + b.dataset.a, { method: 'POST' }); open(id); refresh(); } catch (e) { alert(e.message); } };
    $('detail').scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    const out = $('out');
    const add = (t) => { const atEnd = out.scrollTop + out.clientHeight >= out.scrollHeight - 20; out.textContent += t; if (atEnd) out.scrollTop = out.scrollHeight; };
    try {
      const r = await fetch('/noxio/jobs/' + id + '/events?after=0&follow=1', { headers: { authorization: 'Bearer ' + token }, signal: follow.signal });
      const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
      for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        buf += dec.decode(value, { stream: true });
        let i; while ((i = buf.indexOf('\\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue;
          const ev = JSON.parse(line);
          if (ev.type === 'delta' && ev.data?.content) add(ev.data.content);
          else if (ev.type === 'delta' && ev.data?.reasoning) add(ev.data.reasoning);
          else if (ev.type === 'status' && ev.data?.reason) add('[' + ev.data.status + ': ' + ev.data.reason + ']\\n');
          else if (ev.type === 'note') add('[' + (ev.data?.message || '') + ']\\n');
          else if (ev.type === 'error') add('\\nerror: ' + (ev.data?.message || '') + '\\n');
        }
      }
      const fin = await api('/noxio/jobs/' + id);
      if (fin.taskResult || (fin.text && !out.textContent.includes(fin.text.slice(0, 50)))) add('\\n─── result ───\\n' + (fin.text || ''));
      refresh();
    } catch (e) { if (e.name !== 'AbortError') add('\\n[' + e.message + ']'); }
  }

  $('send').onclick = async () => {
    const prompt = $('prompt').value.trim(); if (!prompt) return;
    $('sendmsg').textContent = '…';
    try {
      const j = await api('/noxio/jobs', { method: 'POST', body: JSON.stringify({ model: $('model').value, prompt, priority: $('urgent').checked ? 'urgent' : 'normal', origin: 'ui', title: prompt.slice(0, 40), background: false }) });
      $('prompt').value = ''; $('sendmsg').textContent = 'queued ' + j.id; refresh(); open(j.id);
    } catch (e) { $('sendmsg').textContent = e.message; }
  };

  async function start() {
    if (!token) return showLogin();
    try {
      $('app').hidden = false;
      await refresh();
      setInterval(() => refresh().catch(() => {}), 4000);
      const models = await api('/v1/models');
      $('model').innerHTML = models.data.filter((x) => x.id !== 'noxio').map((x) => '<option>' + esc(x.id) + '</option>').join('');
    } catch (e) { if (e.message !== 'unauthorized') $('foot').textContent = e.message; }
  }
  start();
})();
</script>
</body>
</html>`;
