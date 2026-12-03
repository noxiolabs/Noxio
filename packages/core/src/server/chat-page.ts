/**
 * @file chat-page.ts
 * @description The chat page at GET /chat, for phones and other computers.
 * Chats live on the hub (/noxio/chats, see chats/bridge.ts), so every device
 * sees the same ones and a slow reply still arrives after the page closes.
 * A chat starts with the orchestrator ('noxio'); when it hands the chat to a
 * bigger model, that model's answer shows up labelled with its name, and
 * follow-ups stay with it until the user picks another (picker or @name).
 * The page is public; its calls need the token, read once from `#token=…`
 * and kept in localStorage (shared with /ui). The 📎 button uploads a file to
 * the hub (POST /v1/uploads) and adds its path to the message.
 *
 * Split view (wide screens): ⧉ turns the page into a row of up to 4 panes,
 * each an iframe of /chat?pane=<id> with its own open chat (remembered per
 * pane in localStorage). The pane list is `noxio-panes`; closing all but one
 * goes back to the single page, keeping that pane's chat.
 *
 * Written with String.raw so the script's regexes keep their backslashes.
 * The script must not contain backticks or "${" (it is a template literal).
 */

export const CHAT_HTML = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">
<meta name="theme-color" content="#141413">
<title>Noxio chat</title>
<style>
:root { --bg:#f6f6f4; --card:#fff; --ink:#1b1b1a; --dim:#6b6b66; --line:#e3e2dd; --acc:#3d5afe; --me:#e8ebff; --chip:#efeee9; --bad:#b3261e; --ok:#1e7d3c; }
@media (prefers-color-scheme: dark) { :root { --bg:#141413; --card:#1d1d1b; --ink:#ecebe6; --dim:#9a9a93; --line:#2e2e2b; --acc:#8c9eff; --me:#262b45; --chip:#2a2a27; --bad:#ff8a80; --ok:#7bd88f; } }
* { box-sizing:border-box; }
html, body { height:100%; }
body { margin:0; background:var(--bg); color:var(--ink); font:15px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif; display:flex; flex-direction:column; }
header { display:flex; gap:8px; align-items:center; padding:10px 16px; border-bottom:1px solid var(--line); background:var(--card); padding-top:max(10px, env(safe-area-inset-top)); }
header .t { flex:1 1 auto; min-width:0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; font-weight:600; cursor:pointer; }
select, button, textarea, input { font:inherit; color:var(--ink); background:var(--card); border:1px solid var(--line); border-radius:10px; }
select { padding:6px 8px; min-width:0; max-width:46vw; }
button { padding:7px 12px; cursor:pointer; flex:0 0 auto; }
button.primary { background:var(--acc); border-color:var(--acc); color:#fff; }
button.small { padding:2px 8px; font-size:12.5px; border-radius:8px; }
#auto { font-size:13px; padding:6px 9px; color:var(--dim); }
#auto[aria-pressed="true"] { background:var(--acc); border-color:var(--acc); color:#fff; }
.perm .why { color:var(--dim); font-size:12.5px; margin-top:2px; }
a { color:var(--acc); }
#log { flex:1 1 auto; overflow-y:auto; padding:16px; display:flex; flex-direction:column; gap:14px; }
.msg { max-width:min(760px, 100%); word-break:break-word; }
.msg.user { align-self:flex-end; background:var(--me); padding:8px 12px; border-radius:14px 14px 4px 14px; max-width:85%; white-space:pre-wrap; }
.msg.assistant { align-self:flex-start; width:100%; }
.who { display:flex; gap:8px; align-items:center; font-size:12.5px; color:var(--dim); margin-bottom:2px; }
.who b { color:var(--ink); background:var(--chip); padding:1px 8px; border-radius:999px; font-weight:600; }
.who .cp { margin-left:auto; }
.route { font-size:13px; color:var(--dim); margin:4px 0; }
.route b { color:var(--acc); }
details.steps { color:var(--dim); font-size:12.5px; margin:2px 0 4px; }
details.steps div { font-family:ui-monospace, Menlo, Consolas, monospace; white-space:pre-wrap; border-left:2px solid var(--line); padding-left:8px; margin-top:4px; }
.wait { font-size:13px; color:var(--dim); display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
.wait::before { content:""; width:10px; height:10px; border-radius:50%; border:2px solid var(--acc); border-right-color:transparent; animation:spin 0.9s linear infinite; }
@keyframes spin { to { transform:rotate(360deg); } }
.err { color:var(--bad); font-size:13.5px; }
.perm { border:1px solid var(--acc); border-radius:10px; padding:8px 10px; margin:6px 0; font-size:13.5px; background:var(--card); }
.perm pre { margin:6px 0; max-height:40vh; overflow:auto; white-space:pre-wrap; word-break:break-word; }
.perm .row { display:flex; gap:8px; margin-top:4px; }
.body p { margin:0 0 8px; } .body p:last-child { margin-bottom:0; }
.body h1, .body h2, .body h3, .body h4 { margin:10px 0 6px; line-height:1.3; } .body h1 { font-size:1.25em; } .body h2 { font-size:1.15em; } .body h3, .body h4 { font-size:1.05em; }
.body ul, .body ol { margin:4px 0 8px; padding-left:22px; }
.body hr { border:0; border-top:1px solid var(--line); margin:10px 0; }
.body blockquote { margin:6px 0; padding-left:10px; border-left:3px solid var(--line); color:var(--dim); }
pre, code { font-family:ui-monospace, Menlo, Consolas, monospace; font-size:13px; }
.code { position:relative; margin:6px 0; }
.code .cp { position:absolute; top:6px; right:6px; }
pre { background:var(--chip); padding:10px; border-radius:8px; overflow-x:auto; white-space:pre; margin:0; }
code { background:var(--chip); padding:0 4px; border-radius:4px; }
pre code { background:none; padding:0; }
form { display:flex; gap:8px; padding:10px 16px; border-top:1px solid var(--line); background:var(--card); padding-bottom:max(10px, env(safe-area-inset-bottom)); }
textarea { flex:1 1 auto; resize:none; padding:9px 12px; max-height:40vh; min-height:42px; }
#pend { display:flex; gap:10px; flex-wrap:wrap; padding:10px 16px 0; background:var(--card); border-top:1px solid var(--line); }
#pend[hidden] { display:none; }
#pend + form { border-top:0; }
.thumb { position:relative; }
.thumb img { width:56px; height:56px; object-fit:cover; border-radius:8px; display:block; border:1px solid var(--line); }
.thumb button { position:absolute; top:-7px; right:-7px; padding:0 6px; border-radius:999px; font-size:12px; line-height:18px; }
.msg.user .imgs { display:flex; gap:6px; flex-wrap:wrap; margin:2px 0 4px; }
.shots { display:flex; gap:6px; flex-wrap:wrap; margin:4px 0; }
.shots img { max-width:min(360px, 100%); border-radius:8px; border:1px solid var(--line); cursor:zoom-in; display:block; }
.msg.user .imgs img { max-width:min(240px, 100%); max-height:240px; border-radius:8px; display:block; cursor:zoom-in; background:var(--chip); min-width:40px; min-height:40px; }
.empty { margin:auto; color:var(--dim); text-align:center; max-width:440px; }
#login { margin:auto; padding:16px; max-width:460px; width:100%; }
#login input { width:100%; padding:9px 12px; margin:8px 0; }
#drawer { position:fixed; inset:0; background:rgba(0,0,0,.4); display:none; z-index:5; }
#drawer.open { display:block; }
#drawer > div { background:var(--card); width:min(320px, 85vw); height:100%; overflow-y:auto; padding:16px; padding-top:max(16px, env(safe-area-inset-top)); }
#drawer .c { display:flex; gap:6px; align-items:center; padding:7px 8px; border-radius:8px; cursor:pointer; }
#drawer .c span { flex:1 1 auto; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
#drawer .c small { color:var(--dim); }
#drawer .c.on { background:var(--chip); }
body.host { flex-direction:row; }
#panes { display:flex; width:100%; height:100%; overflow-x:auto; }
#panes iframe { flex:1 1 0; min-width:340px; height:100%; border:0; border-right:1px solid var(--line); background:var(--bg); }
#panes iframe:last-child { border-right:0; }
body.pane header { gap:6px; padding:8px 10px; }
body.pane header button { padding:6px 9px; }
body.pane select { max-width:34vw; }
body.pane #log, body.pane form, body.pane #pend { padding-left:12px; padding-right:12px; }
#drawer .c .x { visibility:hidden; } #drawer .c:hover .x, #drawer .c.on .x { visibility:visible; }
</style>
</head>
<body>
<header>
  <button id="menu" aria-label="Chats">☰</button>
  <span class="t" id="title" title="Rename">Noxio</span>
  <select id="to" aria-label="Who answers"><option value="noxio">noxio</option></select>
  <button id="auto" aria-pressed="false" title="Auto: safe actions run without asking; risky ones still come to you">Auto</button>
  <button id="new" aria-label="New chat">＋</button>
  <button id="split" hidden aria-label="Open another chat side by side" title="Open another chat side by side">⧉</button>
  <button id="unsplit" hidden aria-label="Close this pane" title="Close this pane">✕</button>
</header>
<div id="login" hidden>
  <p>Paste the hub's token (on the G14: <code>noxio token</code>), or open the link that <code>noxio ui</code> prints.</p>
  <input id="tok" type="password" placeholder="token" autocomplete="off">
  <button class="primary" id="save">Save</button>
</div>
<div id="log"></div>
<div id="pend" hidden></div>
<form id="f"><input id="file" type="file" hidden><button type="button" id="att" aria-label="Attach a file" title="Attach a file">📎</button><textarea id="q" rows="1" placeholder="Message  (@claude, @xwin, @noxio to switch)" enterkeyhint="send"></textarea><button class="primary" id="go">Send</button></form>
<div id="drawer"><div><p><a href="/ui">Status page →</a></p><div id="convs"></div></div></div>
<script>
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); };
  var store = { get: function (k) { try { return localStorage.getItem(k); } catch (e) { return null; } }, set: function (k, v) { try { localStorage.setItem(k, v); } catch (e) {} } };
  // Split view: which pane this is (null on the plain page), and the list of panes.
  var P = new URLSearchParams(location.search).get('pane');
  var framed = window.top !== window.self;
  var chatKey = !P || P === '0' ? 'noxio-chat' : 'noxio-chat-p' + P;
  function getPanes() { try { var a = JSON.parse(localStorage.getItem('noxio-panes') || '[]'); return Array.isArray(a) ? a : []; } catch (e) { return []; } }
  function setPanes(a) { store.set('noxio-panes', JSON.stringify(a)); }
  function newPaneId() { return Math.random().toString(36).slice(2, 8); }
  var wideMq = window.matchMedia('(min-width: 900px)');
  if (!framed && getPanes().length > 1 && wideMq.matches) { host(); return; }

  // The split page: one iframe per pane; panes ask it to add or close one.
  function host() {
    document.body.className = 'host';
    document.body.innerHTML = '<div id="panes"></div>';
    var box = $('panes');
    function draw(focusNew) {
      var ids = getPanes(), have = {};
      Array.prototype.forEach.call(box.querySelectorAll('iframe'), function (f) { have[f.getAttribute('data-pane')] = f; });
      ids.forEach(function (id) {
        if (have[id]) { delete have[id]; return; }
        var f = document.createElement('iframe');
        f.setAttribute('data-pane', id); f.title = 'Chat';
        f.src = '/chat?pane=' + encodeURIComponent(id);
        if (focusNew) f.onload = function () { try { f.contentWindow.document.getElementById('q').focus(); } catch (e) {} };
        box.appendChild(f);
      });
      Object.keys(have).forEach(function (id) { have[id].remove(); });
    }
    window.addEventListener('message', function (e) {
      if (e.origin !== location.origin || !e.data || !e.data.noxio) return;
      var ids = getPanes();
      if (e.data.noxio === 'add') {
        if (ids.length >= 4) return;
        ids.push(newPaneId()); setPanes(ids); draw(true);
      } else if (e.data.noxio === 'close') {
        var gone = String(e.data.pane);
        ids = ids.filter(function (x) { return x !== gone; });
        if (gone !== '0') store.set('noxio-chat-p' + gone, '');
        if (ids.length <= 1) {
          var keep = ids[0];
          if (keep && keep !== '0') { store.set('noxio-chat', store.get('noxio-chat-p' + keep) || ''); store.set('noxio-chat-p' + keep, ''); }
          setPanes([]); location.reload(); return;
        }
        setPanes(ids); draw(false);
      } else if (e.data.noxio === 'done' && document.hidden) document.title = '● Noxio chat';
    });
    document.addEventListener('visibilitychange', function () { if (!document.hidden) document.title = 'Noxio chat'; });
    draw(false);
  }

  var m = location.hash.match(/token=([^&]+)/);
  if (m) { store.set('noxio-token', decodeURIComponent(m[1])); history.replaceState(null, '', location.pathname); }
  var token = store.get('noxio-token') || '';
  var chat = null;          // the open chat: { id, title, responder, running, messages }
  var stream = null;        // AbortController of its event stream
  var pendingTo = 'noxio';  // who answers a chat that doesn't exist yet
  var pendingAuto = false;  // Auto mode for a chat that doesn't exist yet
  var titleBase = document.title;
  var pend = [];            // images picked for the next message: { path (on the hub), url (preview) }
  var imgCache = {};        // image name → blob URL (images need the token, so <img> can't load them directly)
  var imgLoading = {};

  function api(path, opts) {
    opts = opts || {};
    var h = { authorization: 'Bearer ' + token };
    if (opts.body && typeof opts.body === 'string') h['content-type'] = 'application/json';
    return fetch(path, { method: opts.method || 'GET', headers: h, body: opts.body, signal: opts.signal }).then(function (r) {
      if (r.status === 401) { showLogin(); throw new Error('the token was refused'); }
      return r.json().catch(function () { return null; }).then(function (b) {
        if (!r.ok) throw new Error((b && b.error && b.error.message) || ('HTTP ' + r.status));
        return b;
      });
    });
  }

  // Who wrote it, for the label: "noxio", "Claude", "qwen3.5:35b · xwin", "gemma4:e4b · laptop".
  function label(by) {
    if (!by || by === 'noxio') return 'noxio';
    if (by === 'claude' || by.indexOf('claude/') === 0) return 'Claude' + (by.length > 6 ? ' (' + by.slice(7) + ')' : '');
    var at = by.lastIndexOf('@');
    return at > 0 ? by.slice(0, at) + ' · ' + by.slice(at + 1) : by + ' · laptop';
  }

  // Small, safe Markdown: everything is escaped first; only these come back as HTML.
  var FENCE = String.fromCharCode(96, 96, 96), TICK = String.fromCharCode(96);
  var fenceRe = new RegExp(FENCE + '[^\\n]*\\n?([\\s\\S]*?)(?:' + FENCE + '|$)', 'g');
  var tickRe = new RegExp(TICK + '([^' + TICK + '\\n]+)' + TICK, 'g');
  function inline(s) {
    var codes = [];
    s = s.replace(tickRe, function (_, c) { codes.push(c); return '\u0001' + (codes.length - 1) + '\u0001'; });
    s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, function (_, t, u) { return '<a href="' + u + '" target="_blank" rel="noopener noreferrer">' + t + '</a>'; })
      .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, function (_, p, u) { return p + '<a href="' + u + '" target="_blank" rel="noopener noreferrer">' + u + '</a>'; })
      .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
      .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, '$1<i>$2</i>');
    return s.replace(/\u0001(\d+)\u0001/g, function (_, i) { return '<code>' + codes[+i] + '</code>'; });
  }
  function md(src) {
    var blocks = [];
    var t = esc(src).replace(fenceRe, function (_, c) { blocks.push(c.replace(/\n$/, '')); return '\n\u0000' + (blocks.length - 1) + '\u0000\n'; });
    var out = [], para = [], list = null;
    function flush() { if (para.length) { out.push('<p>' + para.join('<br>') + '</p>'); para = []; } if (list) { out.push('</' + list + '>'); list = null; } }
    t.split('\n').forEach(function (line) {
      var mm;
      if ((mm = line.match(/^\u0000(\d+)\u0000$/))) { flush(); out.push('<div class="code"><button type="button" class="small cp" data-code="' + mm[1] + '">Copy</button><pre><code>' + blocks[+mm[1]] + '</code></pre></div>'); return; }
      if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { flush(); out.push('<hr>'); return; }
      if ((mm = line.match(/^(#{1,4})\s+(.*)$/))) { flush(); out.push('<h' + mm[1].length + '>' + inline(mm[2]) + '</h' + mm[1].length + '>'); return; }
      if ((mm = line.match(/^\s*[-*+]\s+(.*)$/)) || (mm = line.match(/^\s*\d+[.)]\s+(.*)$/))) {
        var kind = /^\s*\d/.test(line) ? 'ol' : 'ul';
        if (para.length) { out.push('<p>' + para.join('<br>') + '</p>'); para = []; }
        if (list !== kind) { if (list) out.push('</' + list + '>'); out.push('<' + kind + '>'); list = kind; }
        out.push('<li>' + inline(mm[1]) + '</li>'); return;
      }
      if ((mm = line.match(/^&gt;\s?(.*)$/))) { flush(); out.push('<blockquote>' + inline(mm[1]) + '</blockquote>'); return; }
      if (!line.trim()) { flush(); return; }
      if (list) { out.push('</' + list + '>'); list = null; }
      para.push(inline(line));
    });
    flush();
    return { html: out.join(''), blocks: blocks };
  }
  var codeBlocks = {}; // message id → its code blocks (raw text for Copy)
  function unesc(s) { var d = document.createElement('textarea'); d.innerHTML = s; return d.value; }

  function msgHtml(x) {
    if (x.role === 'user') {
      var im = (x.images || []).map(function (n) { return '<img alt="attached image" data-img="' + esc(n) + '"' + (imgCache[n] ? ' src="' + imgCache[n] + '"' : '') + '>'; }).join('');
      return '<div class="msg user" id="m' + x.id + '">' + (im ? '<div class="imgs">' + im + '</div>' : '') + esc(x.content) + '</div>';
    }
    var h = '<div class="msg assistant" id="m' + x.id + '"><div class="who"><b>' + esc(label(x.by)) + '</b>';
    if (x.status === 'stopped') h += '<span>stopped</span>';
    if (x.content) h += '<button type="button" class="small cp" data-msg="' + x.id + '">Copy</button>';
    h += '</div>';
    if (x.steps && x.steps.length) h += '<details class="steps"><summary>' + x.steps.length + ' step' + (x.steps.length > 1 ? 's' : '') + '</summary><div>' + esc(x.steps.join('\n')) + '</div></details>';
    if (x.content) { var r = md(x.content); codeBlocks[x.id] = r.blocks; h += '<div class="body">' + r.html + '</div>'; }
    if (x.images && x.images.length) h += '<div class="shots">' + x.images.map(function (n) { return '<img alt="screenshot" data-img="' + esc(n) + '"' + (imgCache[n] ? ' src="' + imgCache[n] + '"' : '') + '>'; }).join('') + '</div>';
    if (x.handoff) h += '<div class="route">→ handed to <b>' + esc(label(x.handoff.to)) + '</b>' + (x.handoff.reason ? ' · ' + esc(x.handoff.reason) : '') + '</div>';
    if (x.status === 'streaming') h += '<div class="wait">' + esc(x.waiting || (x.content ? '' : 'thinking…')) + (x.approve ? ' <button type="button" class="small primary" data-approve="' + esc(x.approve) + '">Approve</button>' : '') + '</div>';
    if (x.permission) {
      var pid = esc(x.permission.id);
      h += '<div class="perm"><div><b>' + esc(label(x.by)) + ' wants to:</b> ' + esc(x.permission.title) + '</div>' + (x.permission.reason ? '<div class="why">' + esc(x.permission.reason) + '</div>' : '') + (x.permission.detail ? '<pre>' + esc(x.permission.detail) + '</pre>' : '') +
        '<div class="row"><button type="button" class="small primary" data-perm="' + pid + '" data-allow="1">Approve</button><button type="button" class="small" data-perm="' + pid + '" data-allow="0">Deny</button></div></div>';
    }
    if (x.status === 'error') h += '<div class="err">' + esc(x.error || 'failed') + '</div>';
    return h + '</div>';
  }

  function nearBottom() { var l = $('log'); return l.scrollHeight - l.scrollTop - l.clientHeight < 80; }
  function render() {
    var log = $('log');
    $('title').textContent = chat && chat.title ? chat.title : 'Noxio';
    $('to').value = chat ? chat.responder : pendingTo;
    if (!$('to').value) { var o = document.createElement('option'); o.value = o.textContent = chat ? chat.responder : pendingTo; $('to').appendChild(o); $('to').value = o.value; }
    $('go').textContent = chat && chat.running ? 'Stop' : 'Send';
    var autoOn = chat ? !!chat.auto : pendingAuto;
    $('auto').setAttribute('aria-pressed', autoOn ? 'true' : 'false');
    if (!chat || !chat.messages.length) {
      log.innerHTML = '<div class="empty"><b>noxio</b> answers first: it handles the PC, downloads and quick questions, and hands real work to a bigger model (the PC models or Claude). That model\'s replies show its name, and the chat stays with it until you switch back.<br><br>Pick who answers at the top, or start a message with <code>@claude</code>, <code>@xwin</code> or <code>@noxio</code>.</div>';
      return;
    }
    var stick = nearBottom();
    log.innerHTML = chat.messages.map(msgHtml).join('');
    if (stick) log.scrollTop = log.scrollHeight;
    loadImgs();
  }
  // Fetches attached images with the token and shows them as blob URLs.
  function loadImgs() {
    if (!chat) return;
    var id = chat.id;
    Array.prototype.forEach.call(document.querySelectorAll('#log img[data-img]:not([src])'), function (el) {
      var n = el.getAttribute('data-img');
      if (imgCache[n] || imgLoading[n]) return;
      imgLoading[n] = true;
      fetch('/noxio/chats/' + id + '/images/' + encodeURIComponent(n), { headers: { authorization: 'Bearer ' + token } })
        .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.blob(); })
        .then(function (b) {
          imgCache[n] = URL.createObjectURL(b);
          Array.prototype.forEach.call(document.querySelectorAll('#log img[data-img]'), function (x) { if (x.getAttribute('data-img') === n) x.src = imgCache[n]; });
        })
        .catch(function () {})
        .then(function () { delete imgLoading[n]; });
    });
  }
  function renderPend() {
    var el = $('pend');
    el.hidden = !pend.length;
    el.innerHTML = pend.map(function (p, i) { return '<div class="thumb"><img alt="image to send" src="' + p.url + '"><button type="button" data-unpend="' + i + '" aria-label="Remove image">✕</button></div>'; }).join('');
  }
  $('pend').onclick = function (e) {
    var b = e.target.closest('button[data-unpend]'); if (!b) return;
    var p = pend.splice(+b.dataset.unpend, 1)[0]; if (p) URL.revokeObjectURL(p.url);
    renderPend();
  };
  // Photos are shrunk in the browser (longest side 1600 px, JPEG) so uploads and model prompts stay small.
  // GIFs and images the browser can't decode go up as they are.
  function shrink(f) {
    return new Promise(function (ok) {
      if (!/^image\//.test(f.type) || /gif/i.test(f.type)) { ok(null); return; }
      var u = URL.createObjectURL(f), img = new Image();
      img.onload = function () {
        var k = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
        var c = document.createElement('canvas');
        c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
        var g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(u);
        c.toBlob(function (b) { ok(b ? { blob: b, name: (f.name.replace(/\.[^.]*$/, '') || 'image') + '.jpg' } : null); }, 'image/jpeg', 0.85);
      };
      img.onerror = function () { URL.revokeObjectURL(u); ok(null); };
      img.src = u;
    });
  }
  function renderMsg(x) {
    var el = document.getElementById('m' + x.id);
    if (!el) { render(); return; }
    var stick = nearBottom();
    el.outerHTML = msgHtml(x);
    if (stick) $('log').scrollTop = $('log').scrollHeight;
    loadImgs();
  }

  // Live updates for the open chat. Reconnects after drops; each (re)connect starts with a snapshot.
  function follow(id) {
    if (stream) stream.abort();
    var ctrl = new AbortController(); stream = ctrl;
    var wasRunning = false;
    fetch('/noxio/chats/' + id + '/events', { headers: { authorization: 'Bearer ' + token }, signal: ctrl.signal }).then(function (r) {
      if (r.status === 401) { showLogin(); return; }
      if (r.status === 404) { chat = null; render(); return; }
      var reader = r.body.getReader(), dec = new TextDecoder(), buf = '';
      function pump() {
        return reader.read().then(function (res) {
          if (res.done) throw new Error('closed');
          buf += dec.decode(res.value, { stream: true });
          var i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            var block = buf.slice(0, i); buf = buf.slice(i + 2);
            if (block.indexOf('data:') !== 0) continue;
            var ev; try { ev = JSON.parse(block.slice(5)); } catch (e) { continue; }
            if (!chat || chat.id !== id) return;
            if (ev.type === 'snapshot') { chat = ev.chat; wasRunning = chat.running; render(); }
            else if (ev.type === 'chat') {
              chat.title = ev.title; chat.responder = ev.responder; chat.running = ev.running; chat.auto = ev.auto; render();
              if (wasRunning && !ev.running && document.hidden) { document.title = '● ' + titleBase; if (framed) parent.postMessage({ noxio: 'done' }, location.origin); }
              wasRunning = ev.running;
            } else if (ev.type === 'msg') {
              var k = chat.messages.findIndex(function (x) { return x.id === ev.msg.id; });
              if (k >= 0) { chat.messages[k] = ev.msg; renderMsg(ev.msg); } else { chat.messages.push(ev.msg); render(); }
            } else if (ev.type === 'delta') {
              var x = chat.messages.find(function (y) { return y.id === ev.id; });
              if (x) { x.content += ev.content; renderMsg(x); }
            }
          }
          return pump();
        });
      }
      return pump();
    }).catch(function () {
      if (!ctrl.signal.aborted) setTimeout(function () { if (stream === ctrl && chat && chat.id === id) follow(id); }, 2000);
    });
  }
  document.addEventListener('visibilitychange', function () { if (!document.hidden) document.title = titleBase; });

  function open(id) {
    chat = { id: id, title: '', responder: 'noxio', running: false, messages: [] };
    store.set(chatKey, id);
    render(); follow(id);
  }
  function fresh() { if (stream) stream.abort(); chat = null; pendingTo = $('to').value || 'noxio'; store.set(chatKey, ''); render(); }

  function list() {
    return api('/noxio/chats').then(function (b) {
      $('convs').innerHTML = b.data.map(function (c) {
        return '<div class="c' + (chat && c.id === chat.id ? ' on' : '') + '" data-id="' + c.id + '"><span>' + esc(c.title || 'New chat') + '</span>' + (c.running ? '<small>●</small>' : '') + '<small>' + esc(label(c.responder)) + '</small><button type="button" class="small x" data-del="' + c.id + '" aria-label="Delete">✕</button></div>';
      }).join('') || '<p style="color:var(--dim)">No chats yet.</p>';
    }).catch(function (e) { $('convs').innerHTML = '<p class="err">' + esc(e.message) + '</p>'; });
  }

  function send(text, images) {
    var go = chat ? Promise.resolve(chat.id) : api('/noxio/chats', { method: 'POST', body: JSON.stringify({ responder: pendingTo, auto: pendingAuto }) }).then(function (c) { open(c.id); return c.id; });
    return go.then(function (id) { return api('/noxio/chats/' + id + '/messages', { method: 'POST', body: JSON.stringify({ content: text, images: images && images.length ? images : undefined }) }); })
      .catch(function (e) { alert(e.message); });
  }

  var showLogin = function () { $('login').hidden = false; $('log').hidden = true; $('f').hidden = true; };
  $('save').onclick = function () { token = $('tok').value.trim(); store.set('noxio-token', token); $('login').hidden = true; $('log').hidden = false; $('f').hidden = false; start(); };
  $('f').onsubmit = function (e) {
    e.preventDefault();
    if (chat && chat.running) { api('/noxio/chats/' + chat.id + '/stop', { method: 'POST' }).catch(function () {}); return; }
    var t = $('q').value.trim(); if (!t && !pend.length) return;
    var imgs = pend.map(function (p) { imgCache[p.path.split(/[\\/]/).pop()] = p.url; return p.path; });
    pend = []; renderPend();
    $('q').value = ''; $('q').style.height = ''; send(t, imgs);
  };
  $('q').onkeydown = function (e) { if (e.key === 'Enter' && !e.shiftKey && !('ontouchstart' in window)) { e.preventDefault(); $('f').requestSubmit(); } };
  $('q').oninput = function () { var q = $('q'); q.style.height = ''; q.style.height = q.scrollHeight + 'px'; };
  $('att').onclick = function () { $('file').click(); };
  $('file').onchange = function () {
    var f = $('file').files[0]; $('file').value = '';
    if (!f) return;
    var isImg = /^image\/(png|jpe?g|webp|gif|hei[cf])/i.test(f.type);
    if (isImg && pend.length >= 4) { alert('Up to 4 images per message.'); return; }
    var q = $('q'), was = $('att').textContent; $('att').textContent = '…'; $('att').disabled = true;
    var small = null;
    (isImg ? shrink(f) : Promise.resolve(null))
      .then(function (s) {
        small = s || (isImg && /^image\/(png|jpe?g|webp|gif)$/i.test(f.type) ? { blob: f, name: f.name } : null);
        var up = small || { blob: f, name: f.name };
        return fetch('/v1/uploads?name=' + encodeURIComponent(up.name), { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/octet-stream' }, body: up.blob });
      })
      .then(function (r) { if (r.status === 401) { showLogin(); throw new Error('the token was refused'); } return r.json().then(function (b) { if (!r.ok) throw new Error((b && b.error && b.error.message) || 'HTTP ' + r.status); return b; }); })
      .then(function (b) {
        if (small) { pend.push({ path: b.path, url: URL.createObjectURL(small.blob) }); renderPend(); q.focus(); return; }
        var lead = q.value.trim() ? q.value.trim() + ' ' : (/\.torrent$/i.test(f.name) ? 'Download this: ' : '');
        q.value = lead + '(attached file: ' + b.path + ')'; q.oninput(); q.focus();
      })
      .catch(function (e) { alert('Upload failed: ' + e.message); })
      .then(function () { $('att').textContent = was; $('att').disabled = false; });
  };
  $('log').onclick = function (e) {
    if (e.target.tagName === 'IMG' && e.target.src) { window.open(e.target.src, '_blank', 'noopener'); return; }
    var b = e.target.closest('button'); if (!b) return;
    if (b.dataset.perm && chat) {
      Array.prototype.forEach.call(b.parentNode.querySelectorAll('button'), function (y) { y.disabled = true; });
      api('/noxio/chats/' + chat.id + '/permission', { method: 'POST', body: JSON.stringify({ id: b.dataset.perm, allow: b.dataset.allow === '1' }) })
        .catch(function (err) { alert(err.message); });
      return;
    }
    if (b.dataset.approve) { b.disabled = true; api('/noxio/jobs/' + b.dataset.approve + '/approve', { method: 'POST' }).catch(function (err) { alert(err.message); b.disabled = false; }); return; }
    var text = null;
    if (b.dataset.msg && chat) { var x = chat.messages.find(function (y) { return y.id === b.dataset.msg; }); text = x && x.content; }
    if (b.dataset.code != null) { var mEl = b.closest('.msg'); var blocks = mEl && codeBlocks[mEl.id.slice(1)]; text = blocks && unesc(blocks[+b.dataset.code]); }
    if (text != null) {
      var done = function () { b.textContent = 'Copied'; setTimeout(function () { b.textContent = 'Copy'; }, 1200); };
      if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(text).then(done, function () {});
      else { var ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select(); try { document.execCommand('copy'); done(); } catch (er) {} ta.remove(); }
    }
  };
  $('title').onclick = function () {
    if (!chat) return;
    var t = prompt('Rename this chat', chat.title || ''); if (t == null) return;
    api('/noxio/chats/' + chat.id, { method: 'PATCH', body: JSON.stringify({ title: t.trim() }) }).catch(function (e) { alert(e.message); });
  };
  $('to').onchange = function () {
    var v = $('to').value;
    if (!chat) { pendingTo = v; return; }
    api('/noxio/chats/' + chat.id, { method: 'PATCH', body: JSON.stringify({ responder: v }) }).catch(function (e) { alert(e.message); render(); });
  };
  $('new').onclick = fresh;
  if (framed && P) { document.body.classList.add('pane'); $('split').hidden = false; $('unsplit').hidden = false; }
  else if (!framed) {
    var showSplit = function () { $('split').hidden = !wideMq.matches; };
    showSplit();
    if (wideMq.addEventListener) wideMq.addEventListener('change', showSplit);
  }
  $('split').onclick = function () {
    if (framed) { parent.postMessage({ noxio: 'add' }, location.origin); return; }
    setPanes(['0', newPaneId()]); location.reload();
  };
  $('unsplit').onclick = function () { parent.postMessage({ noxio: 'close', pane: P }, location.origin); };
  $('auto').onclick = function () {
    if (!chat) { pendingAuto = !pendingAuto; render(); return; }
    var want = !chat.auto;
    api('/noxio/chats/' + chat.id, { method: 'PATCH', body: JSON.stringify({ auto: want }) }).then(function () { chat.auto = want; render(); }).catch(function (e) { alert(e.message); });
  };
  $('menu').onclick = function () { list(); $('drawer').classList.add('open'); };
  $('drawer').onclick = function (e) {
    if (e.target === $('drawer')) { $('drawer').classList.remove('open'); return; }
    var del = e.target.closest('[data-del]');
    if (del) {
      if (!confirm('Delete this chat? This removes it on every device.')) return;
      api('/noxio/chats/' + del.dataset.del, { method: 'DELETE' }).then(function () { if (chat && chat.id === del.dataset.del) fresh(); list(); }).catch(function (er) { alert(er.message); });
      return;
    }
    var c = e.target.closest('.c'); if (!c) return;
    $('drawer').classList.remove('open'); open(c.dataset.id);
  };

  function start() {
    if (!token) return showLogin();
    api('/v1/models').then(function (b) {
      var ids = b.data.map(function (x) { return x.id; }).filter(function (id) { return id !== 'noxio'; });
      $('to').innerHTML = '<option value="noxio">noxio</option>' + ids.map(function (id) { return '<option value="' + esc(id) + '">' + esc(label(id)) + '</option>'; }).join('');
      render();
    }).catch(function () {});
    var last = store.get(chatKey);
    if (last) open(last); else render();
  }
  start();
})();
</script>
</body>
</html>`;
